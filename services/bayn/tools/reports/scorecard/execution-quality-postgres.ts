import type { PgClient } from '@effect/sql-pg'
import { Effect, Schema } from 'effect'

import { forwardPerformanceSnapshot } from '@/src/forward-performance/postgres/snapshot'
import { NonNegativeIntegerSchema, StrictNonEmptyStringSchema, SymbolSchema, strictParseOptions } from '@/src/schemas'
import {
  ExecutionQualityFillSlippageRow,
  ExecutionQualityOrderChurnRow,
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
      if (recentDates.length === 0) {
        return {
          windowSessions,
          fillSlippage: [],
          orderChurn: [],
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
        windowFilledIntents: {
          overall: overallFilledIntents,
          byStrategySymbol: byStrategySymbolFilledIntents,
        },
      }
    }),
  )
