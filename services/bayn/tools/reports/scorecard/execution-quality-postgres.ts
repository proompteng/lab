import type { PgClient } from '@effect/sql-pg'
import { Effect, Result, Schema } from 'effect'

import { brokerFeeLedgerPlan } from '@/src/accounting/domain'
import { hashLedgerPlanResult } from '@/src/ledger-plan'
import { feeActivitiesCovered } from '@/src/db/fee-posting'
import { FeeDataJsonbPaths, jsonbTimestamptz } from '@/src/db/jsonb-paths'
import { forwardPerformanceSnapshot } from '@/src/forward-performance/postgres/snapshot'
import {
  NonNegativeIntegerSchema,
  SignedMicrosSchema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
  UtcInstantSchema,
  strictParseOptions,
} from '@/src/schemas'
import {
  ExecutionQualityFillSlippageRow,
  ExecutionQualityOrderChurnRow,
  ExecutionQualityPostedFeeRow,
} from '@/tools/reports/scorecard/multi-horizon-scorecard-receipts'

export const executionQualityWindowSessions = 30

const RecentSessionRow = Schema.Struct({
  sessionDate: StrictNonEmptyStringSchema,
})

const WindowFilledIntentRow = Schema.Struct({
  isOverall: Schema.Boolean,
  strategyName: Schema.NullOr(StrictNonEmptyStringSchema),
  symbol: Schema.NullOr(SymbolSchema),
  filledIntents: NonNegativeIntegerSchema,
})

const decodeRows = <S extends Schema.Constraint>(schema: S) =>
  Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(schema), strictParseOptions))

// A silent fee table is also possible while Alpaca has announced a fee but the REST
// activity has not arrived. Use the latest account cut, never the last successful one.
export const readOvernightCash = (sql: PgClient.PgClient, date: string, account: string, nextOpen: string | null) =>
  sql`
    WITH bounds AS (
      SELECT (${date}::date + 1)::timestamp AT TIME ZONE 'America/New_York' AS midnight,
             (${date}::date + 2)::timestamp AT TIME ZONE 'America/New_York' AS following_midnight,
             ${nextOpen}::timestamptz AS next_open
    ), latest AS (
      SELECT account_id, account_event_id, position_snapshot_id, reconciled_at, status, discrepancies
      FROM reconciliations WHERE account_id=${account}
      ORDER BY reconciled_at DESC, reconciliation_id COLLATE "C" DESC LIMIT 1
    )
    SELECT to_char(r.reconciled_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "reconciledAt",
           a.cash_micros::text AS "cashMicros"
    FROM latest r
    JOIN account_snapshots a ON a.account_id=r.account_id AND a.event_id=r.account_event_id
    JOIN position_snapshots p ON p.account_id=r.account_id AND p.snapshot_id=r.position_snapshot_id
    CROSS JOIN bounds b
    WHERE r.status='EXACT' AND jsonb_array_length(r.discrepancies)=0
      AND p.position_count=0 AND a.cash_micros=a.equity_micros
      AND r.reconciled_at >= b.midnight
      AND (
        (r.reconciled_at < b.following_midnight AND (r.reconciled_at AT TIME ZONE 'America/New_York')::time < TIME '09:30')
        OR (b.next_open > b.following_midnight
          AND statement_timestamp() < b.next_open - interval '2 hours'
          AND statement_timestamp() < b.midnight + interval '72 hours'
          AND NOT EXISTS (
            SELECT 1 FROM broker_events e
            WHERE e.account_id=r.account_id AND e.event_kind IN ('ORDER','FILL')
              AND e.occurred_at >= b.midnight
          ))
      )
      AND r.reconciled_at > statement_timestamp() - interval '2 minutes'
      AND r.reconciled_at <= statement_timestamp()
      AND ${feeActivitiesCovered(sql, account, sql`r.reconciled_at`)}
  `.pipe(
    decodeRows(Schema.Struct({ reconciledAt: UtcInstantSchema, cashMicros: SignedMicrosSchema })),
    Effect.map((rows) => rows.at(0) ?? null),
  )

const decodePriorFees = Schema.decodeUnknownResult(
  Schema.Array(
    Schema.Struct({
      id: StrictNonEmptyStringSchema,
      amount: SignedMicrosSchema,
      ledger: NonNegativeIntegerSchema,
      hash: StrictNonEmptyStringSchema,
    }),
  ),
  strictParseOptions,
)

// A closed date can contain a debit for the preceding session. Anchor the
// comparison to the same pre-midnight account snapshot as the daily audit.
export const readClosedDayFeeDebit = (
  sql: PgClient.PgClient,
  account: string,
  date: string,
  openingEquity: string,
  reconciledAt: string,
) =>
  sql`
    WITH bounds AS (
      SELECT ${date}::date AS day, ${date}::date::timestamp AT TIME ZONE 'America/New_York' AS midnight,
        ${reconciledAt}::timestamptz AS through_at
    ), opening AS (
      SELECT e.occurred_at, a.account_id, a.cash_micros, a.equity_micros
      FROM account_snapshots a JOIN broker_events e USING (event_id, account_id) CROSS JOIN bounds b
      WHERE a.account_id=${account} AND e.occurred_at BETWEEN b.midnight - interval '24 hours' AND b.midnight
      ORDER BY e.occurred_at DESC,e.source_sequence DESC LIMIT 1
    )
    SELECT COALESCE((
      SELECT jsonb_agg(CASE WHEN f.fee_date < b.day AND f.net_amount_micros < 0
        AND NOT (f.data ? 'coinDebit' OR f.data ? 'cryptoCashFee')
        AND f.data->>'date'=f.fee_date::text AND f.data->>'netAmountMicros'=f.net_amount_micros::text
        AND f.data->>'activityId'=f.activity_id AND f.data->>'accountId'=f.account_id
        AND f.first_observed_at = ${jsonbTimestamptz('f.read_evidence', FeeDataJsonbPaths.observedAt)}
        AND f.first_observed_at > o.occurred_at AND f.posted_at BETWEEN f.first_observed_at AND b.through_at
        THEN jsonb_build_object('id',f.activity_id,'amount',f.net_amount_micros::text,
          'ledger',f.tigerbeetle_ledger,'hash',f.ledger_plan_hash) END)
      FROM broker_fee_accounting f WHERE f.account_id=o.account_id
        AND (f.fee_date >= b.day OR f.posted_at IS NULL OR f.posted_at >= o.occurred_at OR f.first_observed_at >= o.occurred_at)
    ),'[]'::jsonb) AS fees
    FROM opening o CROSS JOIN bounds b
    WHERE o.cash_micros=o.equity_micros AND o.equity_micros=${openingEquity}::numeric
      AND NOT EXISTS (SELECT 1 FROM autonomous_cycles c
        WHERE c.account_id=o.account_id AND c.execution_session_date=b.day)
      AND NOT EXISTS (SELECT 1 FROM broker_events e
        WHERE e.account_id=o.account_id AND e.event_kind IN ('ORDER','FILL') AND e.occurred_at>=o.occurred_at)
  `.pipe(
    Effect.map(([row]) => {
      const fees = decodePriorFees(row?.['fees'])
      if (Result.isFailure(fees)) return null
      let debit = 0n
      for (const fee of fees.success) {
        // A matching accrual reduces the posted transfer. Require the immutable
        // plan for the full debit. The audit reader cannot read accrual matches.
        const plan = hashLedgerPlanResult(brokerFeeLedgerPlan(account, fee.id, fee.amount, fee.ledger))
        if (Result.isFailure(plan) || plan.success !== fee.hash) return null
        debit -= BigInt(fee.amount)
      }
      return debit.toString()
    }),
  )

export const readExecutionQuality = (
  sql: PgClient.PgClient,
  asOfDate: string,
  accountId?: string,
  windowSessions = executionQualityWindowSessions,
) =>
  forwardPerformanceSnapshot(sql).withTransaction(
    Effect.gen(function* () {
      yield* sql`SET LOCAL statement_timeout = '25s'`
      yield* sql`SET LOCAL lock_timeout = '2s'`

      // Use sargable predicates (avoid `($1 IS NULL OR account_id = $1)`) so PostgreSQL pushes
      // `account_id` into the underlying view scans, and materialize `recent_sessions` once.
      // Exclude fee-only dates from `recent_sessions` so delayed/settlement-only postings never
      // displace execution sessions in a bounded window.
      const recentSessionRows = yield* (
        accountId === undefined
          ? sql`
              SELECT DISTINCT to_char(session_date, 'YYYY-MM-DD') AS "sessionDate"
              FROM (
                SELECT session_date FROM public.execution_fill_slippage_daily
                WHERE session_date <= ${asOfDate}::date
                UNION
                SELECT session_date FROM public.execution_order_churn_daily
                WHERE session_date <= ${asOfDate}::date
              ) AS observed
              ORDER BY "sessionDate" DESC
              LIMIT ${windowSessions}
            `
          : sql`
              SELECT DISTINCT to_char(session_date, 'YYYY-MM-DD') AS "sessionDate"
              FROM (
                SELECT session_date FROM public.execution_fill_slippage_daily
                WHERE session_date <= ${asOfDate}::date
                  AND account_id = ${accountId}
                UNION
                SELECT session_date FROM public.execution_order_churn_daily
                WHERE session_date <= ${asOfDate}::date
                  AND account_id = ${accountId}
              ) AS observed
              ORDER BY "sessionDate" DESC
              LIMIT ${windowSessions}
            `
      ).pipe(decodeRows(RecentSessionRow))

      const recentDates = recentSessionRows.map((row) => row.sessionDate)
      const oldestExecutionDate = recentDates.at(-1)
      // This is a retrospective statement. Observation time bounds visibility, never the trade date.
      // Migration 0130 only permits canonical UTC source times on crypto. Strip fractional seconds
      // before converting so PostgreSQL's microsecond rounding cannot cross local midnight.
      const accountScope = accountId === undefined ? sql.literal('TRUE') : sql.in('account_id', [accountId])
      const postedFees = yield* sql`
        WITH fee_rows AS (
          SELECT f.account_id, f.first_observed_at, f.posted_at, f.net_amount_micros, f.coin_cost_basis_micros,
            coalesce(
              ((left(f.read_evidence->>'sourceCreatedAt', 19) || 'Z')::timestamptz AT TIME ZONE 'America/New_York')::date,
              f.fee_date
            ) AS session_date,
            f.read_evidence->>'sourceCreatedAt' AS source_time,
            (f.data ? 'coinDebit' OR f.data->>'cryptoCashFee' = 'true')
              AND f.read_evidence->>'sourceCreatedAt' IS NULL AS missing_source
          FROM public.broker_fee_accounting AS f
          WHERE f.first_observed_at <= transaction_timestamp() AND ${accountScope}
        ), coin_accruals AS (
          -- View 0102 also contains unmatched statement residuals. Remove each copy once,
          -- retaining its authoritative statement date and full posting timestamp below.
          SELECT account_id, effective_at, cost_basis_micros, posted
          FROM public.broker_inventory_debits
          WHERE effective_at <= transaction_timestamp() AND cost_basis_micros > 0 AND ${accountScope}
          EXCEPT ALL
          SELECT account_id, first_observed_at, coin_cost_basis_micros, posted_at IS NOT NULL
          FROM fee_rows WHERE coin_cost_basis_micros > 0
        ), charges AS (
          SELECT session_date, -net_amount_micros AS cash_micros, coin_cost_basis_micros AS coin_micros,
            posted_at IS NOT NULL AND posted_at <= transaction_timestamp() AS posted, source_time, missing_source
          FROM fee_rows
          UNION ALL
          -- The inventory view exposes an effective date, not a verified execution timestamp.
          SELECT (effective_at AT TIME ZONE 'America/New_York')::date, 0, cost_basis_micros, posted, NULL, true
          FROM coin_accruals
        ), recent_fee_dates AS (
          SELECT session_date,
            coalesce(sum(cash_micros) FILTER (WHERE posted), 0)::numeric(39, 0)::text AS "postedFeeDebitMicros",
            coalesce(sum(coin_micros) FILTER (WHERE posted), 0)::numeric(39, 0)::text AS "postedCoinCostMicros",
            count(*) FILTER (WHERE NOT posted)::integer AS "pendingFeeCount",
            CASE WHEN bool_or(missing_source) THEN NULL ELSE count(source_time)::integer END AS "cryptoFeeCount"
          FROM charges
          WHERE session_date BETWEEN ${oldestExecutionDate ?? '-infinity'}::date AND ${asOfDate}::date
          GROUP BY session_date
          ORDER BY session_date DESC
          -- With executions, retain all later fee-only dates without displacing a fill.
          LIMIT ${oldestExecutionDate === undefined ? windowSessions : null}
        )
        SELECT to_char(session_date, 'YYYY-MM-DD') AS "sessionDate",
          "postedFeeDebitMicros", "postedCoinCostMicros", "pendingFeeCount", "cryptoFeeCount"
        FROM recent_fee_dates
        ORDER BY session_date
      `.pipe(decodeRows(ExecutionQualityPostedFeeRow))

      if (recentDates.length === 0) {
        return {
          windowSessions,
          fillSlippage: [],
          orderChurn: [],
          postedFees,
          windowFilledIntents: {
            overall: 0,
            byStrategySymbol: [],
          },
        }
      }

      const fillSlippage = yield* (
        accountId === undefined
          ? sql`
              SELECT
                to_char(s.session_date, 'YYYY-MM-DD') AS "sessionDate",
                s.symbol,
                s.side,
                s.strategy_name AS "strategyName",
                s.strategy_parameter_schema_version AS "strategyParameterSchemaVersion",
                s.fill_count::integer AS "fillCount",
                round(coalesce(s.total_notional_micros, 0))::numeric(39, 0)::text AS "totalNotionalMicros",
                coalesce(s.total_fill_fee_micros, 0)::numeric(39, 0)::text AS "totalFillFeeMicros",
                s.limit_benchmark_fill_count::integer AS "limitBenchmarkFillCount",
                s.limit_price_improvement_bps::double precision AS "limitPriceImprovementBps",
                coalesce(s.limit_price_improvement_micros, 0)::double precision AS "limitPriceImprovementMicros",
                coalesce(s.limit_benchmark_notional_micros, 0)::double precision AS "limitBenchmarkNotionalMicros",
                s.reference_benchmark_fill_count::integer AS "referenceBenchmarkFillCount",
                s.reference_slippage_bps::double precision AS "referenceSlippageBps",
                coalesce(s.reference_slippage_micros, 0)::double precision AS "referenceSlippageMicros",
                coalesce(s.reference_benchmark_notional_micros, 0)::double precision AS "referenceBenchmarkNotionalMicros",
                s.fill_fee_bps::double precision AS "fillFeeBps"
              FROM public.execution_fill_slippage_daily AS s
              WHERE s.session_date = ANY(${recentDates}::date[])
              ORDER BY s.session_date ASC, s.strategy_name NULLS FIRST, s.symbol ASC, s.side ASC
            `
          : sql`
              SELECT
                to_char(s.session_date, 'YYYY-MM-DD') AS "sessionDate",
                s.symbol,
                s.side,
                s.strategy_name AS "strategyName",
                s.strategy_parameter_schema_version AS "strategyParameterSchemaVersion",
                s.fill_count::integer AS "fillCount",
                round(coalesce(s.total_notional_micros, 0))::numeric(39, 0)::text AS "totalNotionalMicros",
                coalesce(s.total_fill_fee_micros, 0)::numeric(39, 0)::text AS "totalFillFeeMicros",
                s.limit_benchmark_fill_count::integer AS "limitBenchmarkFillCount",
                s.limit_price_improvement_bps::double precision AS "limitPriceImprovementBps",
                coalesce(s.limit_price_improvement_micros, 0)::double precision AS "limitPriceImprovementMicros",
                coalesce(s.limit_benchmark_notional_micros, 0)::double precision AS "limitBenchmarkNotionalMicros",
                s.reference_benchmark_fill_count::integer AS "referenceBenchmarkFillCount",
                s.reference_slippage_bps::double precision AS "referenceSlippageBps",
                coalesce(s.reference_slippage_micros, 0)::double precision AS "referenceSlippageMicros",
                coalesce(s.reference_benchmark_notional_micros, 0)::double precision AS "referenceBenchmarkNotionalMicros",
                s.fill_fee_bps::double precision AS "fillFeeBps"
              FROM public.execution_fill_slippage_daily AS s
              WHERE s.account_id = ${accountId}
                AND s.session_date = ANY(${recentDates}::date[])
              ORDER BY s.session_date ASC, s.strategy_name NULLS FIRST, s.symbol ASC, s.side ASC
            `
      ).pipe(decodeRows(ExecutionQualityFillSlippageRow))

      const orderChurn = yield* (
        accountId === undefined
          ? sql`
              SELECT
                to_char(c.session_date, 'YYYY-MM-DD') AS "sessionDate",
                c.symbol,
                c.strategy_name AS "strategyName",
                c.strategy_parameter_schema_version AS "strategyParameterSchemaVersion",
                c.order_count::integer AS "orderCount",
                c.filled_orders::integer AS "filledOrders",
                c.canceled_orders::integer AS "canceledOrders",
                c.expired_orders::integer AS "expiredOrders",
                c.rejected_orders::integer AS "rejectedOrders",
                c.partially_executed_orders::integer AS "partiallyExecutedOrders",
                c.intent_order_count::integer AS "intentOrderCount",
                c.filled_intents::integer AS "filledIntents",
                c.cancel_ratio::double precision AS "cancelRatio",
                c.partial_fill_rate::double precision AS "partialFillRate",
                c.orders_per_filled_intent::double precision AS "ordersPerFilledIntent"
              FROM public.execution_order_churn_daily AS c
              WHERE c.session_date = ANY(${recentDates}::date[])
              ORDER BY c.session_date ASC, c.strategy_name NULLS FIRST, c.symbol ASC
            `
          : sql`
              SELECT
                to_char(c.session_date, 'YYYY-MM-DD') AS "sessionDate",
                c.symbol,
                c.strategy_name AS "strategyName",
                c.strategy_parameter_schema_version AS "strategyParameterSchemaVersion",
                c.order_count::integer AS "orderCount",
                c.filled_orders::integer AS "filledOrders",
                c.canceled_orders::integer AS "canceledOrders",
                c.expired_orders::integer AS "expiredOrders",
                c.rejected_orders::integer AS "rejectedOrders",
                c.partially_executed_orders::integer AS "partiallyExecutedOrders",
                c.intent_order_count::integer AS "intentOrderCount",
                c.filled_intents::integer AS "filledIntents",
                c.cancel_ratio::double precision AS "cancelRatio",
                c.partial_fill_rate::double precision AS "partialFillRate",
                c.orders_per_filled_intent::double precision AS "ordersPerFilledIntent"
              FROM public.execution_order_churn_daily AS c
              WHERE c.account_id = ${accountId}
                AND c.session_date = ANY(${recentDates}::date[])
              ORDER BY c.session_date ASC, c.strategy_name NULLS FIRST, c.symbol ASC
            `
      ).pipe(decodeRows(ExecutionQualityOrderChurnRow))

      const windowFilledIntentRows = yield* (
        accountId === undefined
          ? sql`
              WITH latest_orders AS (
                SELECT DISTINCT ON (o.account_id, o.broker_order_id)
                  o.account_id,
                  o.broker_order_id,
                  o.parent_broker_order_id,
                  o.intent_id,
                  o.symbol,
                  o.filled_quantity_atoms,
                  (min(e.occurred_at) OVER (PARTITION BY o.account_id, o.broker_order_id)
                    AT TIME ZONE 'America/New_York')::date AS session_date
                FROM public.orders AS o
                JOIN public.broker_events AS e USING (event_id)
                ORDER BY o.account_id, o.broker_order_id, o.broker_updated_at COLLATE "C" DESC, e.source_sequence DESC
              ), window_orders AS (
                SELECT
                  o.symbol,
                  i.strategy_name,
                  i.intent_id,
                  o.filled_quantity_atoms
                FROM latest_orders AS o
                LEFT JOIN latest_orders AS parent ON parent.account_id = o.account_id
                  AND parent.broker_order_id = o.parent_broker_order_id AND parent.symbol = o.symbol
                LEFT JOIN public.intents AS i ON i.account_id = o.account_id AND i.symbol = o.symbol
                  AND i.intent_id = coalesce(o.intent_id, parent.intent_id)
                WHERE o.session_date = ANY(${recentDates}::date[])
              )
              SELECT
                (grouping(symbol) = 1) AS "isOverall",
                strategy_name AS "strategyName",
                symbol,
                count(DISTINCT intent_id) FILTER (WHERE filled_quantity_atoms > 0)::integer AS "filledIntents"
              FROM window_orders
              GROUP BY GROUPING SETS ((), (strategy_name, symbol))
              ORDER BY grouping(symbol) DESC, strategy_name NULLS FIRST, symbol ASC NULLS FIRST
            `
          : sql`
              WITH latest_orders AS (
                SELECT DISTINCT ON (o.account_id, o.broker_order_id)
                  o.account_id,
                  o.broker_order_id,
                  o.parent_broker_order_id,
                  o.intent_id,
                  o.symbol,
                  o.filled_quantity_atoms,
                  (min(e.occurred_at) OVER (PARTITION BY o.account_id, o.broker_order_id)
                    AT TIME ZONE 'America/New_York')::date AS session_date
                FROM public.orders AS o
                JOIN public.broker_events AS e USING (event_id)
                WHERE o.account_id = ${accountId}
                ORDER BY o.account_id, o.broker_order_id, o.broker_updated_at COLLATE "C" DESC, e.source_sequence DESC
              ), window_orders AS (
                SELECT
                  o.symbol,
                  i.strategy_name,
                  i.intent_id,
                  o.filled_quantity_atoms
                FROM latest_orders AS o
                LEFT JOIN latest_orders AS parent ON parent.account_id = o.account_id
                  AND parent.broker_order_id = o.parent_broker_order_id AND parent.symbol = o.symbol
                LEFT JOIN public.intents AS i ON i.account_id = o.account_id AND i.symbol = o.symbol
                  AND i.intent_id = coalesce(o.intent_id, parent.intent_id)
                WHERE o.session_date = ANY(${recentDates}::date[])
              )
              SELECT
                (grouping(symbol) = 1) AS "isOverall",
                strategy_name AS "strategyName",
                symbol,
                count(DISTINCT intent_id) FILTER (WHERE filled_quantity_atoms > 0)::integer AS "filledIntents"
              FROM window_orders
              GROUP BY GROUPING SETS ((), (strategy_name, symbol))
              ORDER BY grouping(symbol) DESC, strategy_name NULLS FIRST, symbol ASC NULLS FIRST
            `
      ).pipe(decodeRows(WindowFilledIntentRow))

      const overallFilledIntents = windowFilledIntentRows.find((row) => row.isOverall)?.filledIntents ?? 0
      const byStrategySymbolFilledIntents = windowFilledIntentRows.flatMap((row) =>
        row.isOverall || row.symbol === null
          ? []
          : [{ strategyName: row.strategyName, symbol: row.symbol, filledIntents: row.filledIntents }],
      )

      return {
        windowSessions,
        fillSlippage,
        orderChurn,
        postedFees,
        windowFilledIntents: {
          overall: overallFilledIntents,
          byStrategySymbol: byStrategySymbolFilledIntents,
        },
      }
    }),
  )
