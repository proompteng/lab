import type { PgClient } from '@effect/sql-pg'
import { Effect, Schema } from 'effect'

import { forwardPerformanceSnapshot } from '@/src/forward-performance/postgres/snapshot'
import { strictParseOptions } from '@/src/schemas'
import {
  ExecutionQualityFillSlippageRow,
  ExecutionQualityOrderChurnRow,
} from '@/tools/reports/scorecard/multi-horizon-scorecard-receipts'

export const executionQualityWindowSessions = 30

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
      const account = accountId ?? null

      const fillSlippage = yield* sql`
        WITH recent_sessions AS (
          SELECT DISTINCT session_date
          FROM (
            SELECT session_date FROM public.execution_fill_slippage_daily
            WHERE session_date <= ${asOfDate}::date
              AND (${account}::text IS NULL OR account_id = ${account})
            UNION
            SELECT session_date FROM public.execution_order_churn_daily
            WHERE session_date <= ${asOfDate}::date
              AND (${account}::text IS NULL OR account_id = ${account})
          ) AS observed
          ORDER BY session_date DESC
          LIMIT ${windowSessions}
        )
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
        JOIN recent_sessions AS r ON r.session_date = s.session_date
        WHERE (${account}::text IS NULL OR s.account_id = ${account})
        ORDER BY s.session_date ASC, s.strategy_name NULLS FIRST, s.symbol ASC, s.side ASC
      `.pipe(decodeRows(ExecutionQualityFillSlippageRow))

      const orderChurn = yield* sql`
        WITH recent_sessions AS (
          SELECT DISTINCT session_date
          FROM (
            SELECT session_date FROM public.execution_fill_slippage_daily
            WHERE session_date <= ${asOfDate}::date
              AND (${account}::text IS NULL OR account_id = ${account})
            UNION
            SELECT session_date FROM public.execution_order_churn_daily
            WHERE session_date <= ${asOfDate}::date
              AND (${account}::text IS NULL OR account_id = ${account})
          ) AS observed
          ORDER BY session_date DESC
          LIMIT ${windowSessions}
        )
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
        JOIN recent_sessions AS r ON r.session_date = c.session_date
        WHERE (${account}::text IS NULL OR c.account_id = ${account})
        ORDER BY c.session_date ASC, c.strategy_name NULLS FIRST, c.symbol ASC
      `.pipe(decodeRows(ExecutionQualityOrderChurnRow))

      return {
        windowSessions,
        fillSlippage,
        orderChurn,
      }
    }),
  )
