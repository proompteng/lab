import { expect, test } from 'bun:test'
import { Effect, Result } from 'effect'

import { OrderSide } from '@/src/execution/contracts'
import { postgresQueryFixture } from '@/src/testing/postgres-fixture.test-support'
import { readExecutionQuality } from '@/tools/reports/scorecard/execution-quality-postgres'
import { buildScorecard, renderScorecardMarkdown } from '@/tools/reports/scorecard/multi-horizon-scorecard-core'

const noCrypto = { postedCoinCostMicros: '0', cryptoFeeCount: 0 }
const fillSlippageRows = [
  {
    sessionDate: '2026-12-23',
    symbol: 'NVDA',
    side: OrderSide.Buy,
    strategyName: 'jev',
    strategyParameterSchemaVersion: 'bayn.jev.protocol.v59',
    fillCount: 19,
    totalNotionalMicros: '229771500000',
    totalFillFeeMicros: '0',
    limitBenchmarkFillCount: 19,
    limitPriceImprovementBps: 0.5,
    limitPriceImprovementMicros: 11_488_575,
    limitBenchmarkNotionalMicros: 229_771_500_000,
    referenceBenchmarkFillCount: 19,
    referenceSlippageBps: 0.25,
    referenceSlippageMicros: 5_744_287.5,
    referenceBenchmarkNotionalMicros: 229_771_500_000,
    fillFeeBps: 0,
  },
  {
    sessionDate: '2026-12-24',
    symbol: 'QQQ',
    side: OrderSide.Sell,
    strategyName: 'jev',
    strategyParameterSchemaVersion: 'bayn.jev.protocol.v59',
    fillCount: 9,
    totalNotionalMicros: '167549970000',
    totalFillFeeMicros: '0',
    limitBenchmarkFillCount: 9,
    limitPriceImprovementBps: 0,
    limitPriceImprovementMicros: 0,
    limitBenchmarkNotionalMicros: 167_549_970_000,
    referenceBenchmarkFillCount: 9,
    referenceSlippageBps: 0.1,
    referenceSlippageMicros: 1_675_499.7,
    referenceBenchmarkNotionalMicros: 167_549_970_000,
    fillFeeBps: 0,
  },
]

test('readExecutionQuality reads account-scoped posted broker fees from broker_fee_accounting and feeds buildScorecard', async () => {
  const queries: Array<{ readonly text: string; readonly values: readonly unknown[] }> = []
  const accountId = '11111111-1234-4234-8123-000000000001'
  const sql = postgresQueryFixture(
    Object.assign(
      (parts: TemplateStringsArray, ...values: readonly unknown[]) => {
        const text = parts.join('?')
        queries.push({ text, values })
        if (text.includes('SET TRANSACTION') || text.includes('SET LOCAL')) return Effect.succeed([])
        if (text.includes('FROM public.execution_fill_slippage_daily') && text.includes('UNION')) {
          expect(text).not.toContain('broker_fee_accounting')
          expect(values).toEqual(['2026-12-24', accountId, '2026-12-24', accountId, 30])
          return Effect.succeed([{ sessionDate: '2026-12-24' }, { sessionDate: '2026-12-23' }])
        }
        if (text.includes('FROM public.execution_fill_slippage_daily AS s')) {
          expect(values).toEqual([accountId, ['2026-12-24', '2026-12-23']])
          return Effect.succeed(fillSlippageRows)
        }
        if (text.includes('FROM public.execution_order_churn_daily AS c')) {
          expect(values).toEqual([accountId, ['2026-12-24', '2026-12-23']])
          return Effect.succeed([])
        }
        if (text.includes('AS "isOverall"')) {
          return Effect.succeed([{ isOverall: true, strategyName: null, symbol: null, filledIntents: 0 }])
        }
        if (text.includes('FROM public.broker_fee_accounting AS f')) {
          expect(text).toContain("AT TIME ZONE 'America/New_York'")
          expect(text).toContain('f.first_observed_at <= transaction_timestamp()')
          expect(text).toContain('FROM public.broker_inventory_debits')
          expect(text).toContain('EXCEPT ALL')
          expect(text).toContain('sum(coin_micros) FILTER (WHERE posted)')
          expect(text).toContain('sum(cash_micros) FILTER (WHERE posted)')
          expect(text).toContain('posted_at IS NOT NULL AND posted_at <= transaction_timestamp() AS posted')
          expect(text).toContain('FILTER (WHERE NOT posted)')
          const [query, params] = postgresQueryFixture()(parts, ...values).compile()
          expect(query.match(/"account_id" IN /g)).toHaveLength(2)
          expect(params).toEqual([accountId, accountId, '2026-12-23', '2026-12-24', null])
          return Effect.succeed([
            { sessionDate: '2026-12-23', postedFeeDebitMicros: '2390000', pendingFeeCount: 0, ...noCrypto },
            { sessionDate: '2026-12-24', postedFeeDebitMicros: '1730000', pendingFeeCount: 1, ...noCrypto },
          ])
        }
        return Effect.die(`Unexpected query: ${text}`)
      },
      { withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect },
    ),
  )

  const executionQuality = await Effect.runPromise(readExecutionQuality(sql, '2026-12-24', accountId))
  expect(queries.some((q) => q.text.includes("SET LOCAL statement_timeout = '25s'"))).toBe(true)
  expect(queries.some((q) => q.text.includes("SET LOCAL lock_timeout = '2s'"))).toBe(true)
  expect(executionQuality.postedFees).toEqual([
    { sessionDate: '2026-12-23', postedFeeDebitMicros: '2390000', pendingFeeCount: 0, ...noCrypto },
    { sessionDate: '2026-12-24', postedFeeDebitMicros: '1730000', pendingFeeCount: 1, ...noCrypto },
  ])

  const scorecard = Result.getOrThrow(buildScorecard({ intraday: [], executionQuality }))
  expect(scorecard.executionQuality?.summary).toMatchObject({
    totalFillFeeMicros: '0',
    avgFillFeeBps: 0,
    postedFeeDebitMicros: '4120000',
    pendingPostedFeeCount: 1,
    observedFeeMicros: '4120000',
    totalFeeMicros: null,
  })
  expect(scorecard.executionQuality?.summary.avgTotalFeeBps).toBeNull()
  expect(renderScorecardMarkdown(scorecard)).toContain('fee rate unavailable (direct $0.00, posted $4.12, 1 pending)')
})

test('readExecutionQuality supports unscoped reads, empty windows, and fee-settlement-only fallback', async () => {
  const emptySql = postgresQueryFixture(
    Object.assign(
      (parts: TemplateStringsArray, ...values: readonly unknown[]) => {
        const text = parts.join('?')
        if (text.includes('SET TRANSACTION') || text.includes('SET LOCAL')) return Effect.succeed([])
        if (text.includes('FROM public.execution_fill_slippage_daily') && text.includes('UNION')) {
          expect(text).not.toContain('broker_fee_accounting')
          expect(values).toEqual(['2026-12-24', '2026-12-24', 30])
          return Effect.succeed([])
        }
        if (text.includes('FROM public.broker_fee_accounting AS f')) {
          expect(text).toContain('recent_fee_dates')
          const [query, params] = postgresQueryFixture()(parts, ...values).compile()
          expect(query).not.toContain('"account_id" IN')
          expect(params).toEqual(['-infinity', '2026-12-24', 30])
          return Effect.succeed([])
        }
        return Effect.die(`Unexpected query: ${text}`)
      },
      { withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect },
    ),
  )
  const empty = await Effect.runPromise(readExecutionQuality(emptySql, '2026-12-24'))
  expect(empty).toEqual({
    windowSessions: 30,
    fillSlippage: [],
    orderChurn: [],
    postedFees: [],
    windowFilledIntents: { overall: 0, byStrategySymbol: [] },
  })

  const feeOnlySql = postgresQueryFixture(
    Object.assign(
      (parts: TemplateStringsArray, ...values: readonly unknown[]) => {
        const text = parts.join('?')
        if (text.includes('SET TRANSACTION') || text.includes('SET LOCAL')) return Effect.succeed([])
        if (text.includes('FROM public.execution_fill_slippage_daily') && text.includes('UNION')) {
          expect(text).not.toContain('account_id')
          expect(text).not.toContain('broker_fee_accounting')
          expect(values).toEqual(['2026-10-23', '2026-10-23', 30])
          return Effect.succeed([])
        }
        if (text.includes('FROM public.broker_fee_accounting AS f')) {
          expect(text).toContain('recent_fee_dates')
          expect(text).toContain("AT TIME ZONE 'America/New_York'")
          expect(text).toContain('f.first_observed_at <= transaction_timestamp()')
          const [query, params] = postgresQueryFixture()(parts, ...values).compile()
          expect(query).not.toContain('"account_id" IN')
          expect(params).toEqual(['-infinity', '2026-10-23', 30])
          return Effect.succeed([
            { sessionDate: '2026-10-23', postedFeeDebitMicros: '218220000', pendingFeeCount: 0, ...noCrypto },
          ])
        }
        return Effect.die(`Unexpected query: ${text}`)
      },
      { withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect },
    ),
  )
  const feeOnly = await Effect.runPromise(readExecutionQuality(feeOnlySql, '2026-10-23'))
  expect(feeOnly.postedFees).toEqual([
    { sessionDate: '2026-10-23', postedFeeDebitMicros: '218220000', pendingFeeCount: 0, ...noCrypto },
  ])
  const scorecard = Result.getOrThrow(buildScorecard({ intraday: [], executionQuality: feeOnly }))
  expect(scorecard.executionQuality).toMatchObject({
    observedSessions: 1,
    firstSession: '2026-10-23',
    lastSession: '2026-10-23',
    summary: {
      totalNotionalMicros: '0',
      postedFeeDebitMicros: '218220000',
      pendingPostedFeeCount: 0,
      observedFeeMicros: '218220000',
      totalFeeMicros: null,
      avgTotalFeeBps: null,
    },
  })
})
