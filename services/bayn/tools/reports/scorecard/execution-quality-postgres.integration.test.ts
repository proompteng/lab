import { expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, Redacted, Result } from 'effect'

import { postgresMigrations } from '@/src/db/postgres-migrations'
import { provideTestLayer } from '@/src/effect-test-support'
import { Broker, OrderSide, OrderStatus } from '@/src/execution/contracts'
import { sha256 } from '@/src/hash'
import { baynTestPostgresUrl } from '@/src/test-environment.test-support'
import { localPostgresTestUrl } from '@/tools/ci/postgres-test-databases'
import { readExecutionQuality } from '@/tools/reports/scorecard/execution-quality-postgres'
import { buildScorecard, renderScorecardMarkdown } from '@/tools/reports/scorecard/multi-horizon-scorecard-core'
import type { ExecutionQualityPostedFeeRow } from '@/tools/reports/scorecard/multi-horizon-scorecard-receipts'

const postgresTest = baynTestPostgresUrl === undefined ? test.skip : test

const testLayer = () => {
  const url = localPostgresTestUrl(baynTestPostgresUrl)
  return Layer.mergeAll(NodeServices.layer, PgClient.layer({ url: Redacted.make(url.toString()), maxConnections: 1 }))
}

const cashOnly = (
  sessionDate: ExecutionQualityPostedFeeRow['sessionDate'],
  postedFeeDebitMicros: string,
  cryptoFeeCount: number | null = 0,
  pendingFeeCount = 0,
) => ({ sessionDate, postedFeeDebitMicros, postedCoinCostMicros: '0', pendingFeeCount, cryptoFeeCount })

let sequence = 0

const seedOrderAndFill = (
  sql: PgClient.PgClient,
  input: {
    readonly accountId: string
    readonly symbol: string
    readonly orderId: string
    readonly fillId: string
    readonly side: OrderSide
    readonly occurredAt: string
    readonly quantityAtoms: string
    readonly priceAtoms: string
    readonly limitPriceMicros: string
    readonly feeMicros?: string
  },
) =>
  sql.withTransaction(
    Effect.gen(function* () {
      const orderEventId = sha256(`${input.accountId}:order:${input.orderId}`)
      const fillEventId = sha256(`${input.accountId}:fill:${input.fillId}`)
      const clientOrderId = `client-${input.orderId}`
      const feeMicros = input.feeMicros ?? '0'
      yield* sql`
        INSERT INTO public.broker_events (
          event_id, schema_version, content_hash, event_kind, broker,
          account_id, source_event_id, source_sequence, occurred_at, observed_at
        ) VALUES
          (${orderEventId}, 'bayn.paper-broker-event.v1', ${orderEventId}, 'ORDER', ${Broker.Alpaca},
           ${input.accountId}, ${`order:${input.orderId}:${input.occurredAt}`}, ${++sequence},
           ${input.occurredAt}::timestamptz, ${input.occurredAt}::timestamptz),
          (${fillEventId}, 'bayn.paper-broker-event.v1', ${fillEventId}, 'FILL', ${Broker.Alpaca},
           ${input.accountId}, ${`fill:${input.fillId}`}, ${++sequence},
           ${input.occurredAt}::timestamptz, ${input.occurredAt}::timestamptz)
      `
      yield* sql`
        INSERT INTO public.orders (
          event_id, account_id, schema_version, broker_order_id, client_order_id, intent_id,
          symbol, side, order_type, time_in_force, quantity_atoms, filled_quantity_atoms,
          limit_price_micros, parent_broker_order_id, status, broker_updated_at
        ) VALUES (
          ${orderEventId}, ${input.accountId}, 'bayn.order.v3', ${input.orderId}, ${clientOrderId}, NULL,
          ${input.symbol}, ${input.side}, 'LIMIT', 'DAY', ${input.quantityAtoms}, ${input.quantityAtoms},
          ${input.limitPriceMicros}, NULL, ${OrderStatus.Filled}, ${input.occurredAt}
        )
      `
      yield* sql`
        INSERT INTO public.fills (
          event_id, account_id, schema_version, fill_id, broker_order_id,
          client_order_id, symbol, side, quantity_atoms, price_atoms, fee_micros, source_timestamp
        ) VALUES (
          ${fillEventId}, ${input.accountId}, 'bayn.fill.v2', ${input.fillId}, ${input.orderId},
          ${clientOrderId}, ${input.symbol}, ${input.side}, ${input.quantityAtoms}, ${input.priceAtoms},
          ${feeMicros}, ${input.occurredAt}
        )
      `
    }),
  )

const seedBrokerFee = (
  sql: PgClient.PgClient,
  input: {
    readonly accountId: string
    readonly activityId: string
    readonly feeDate: string
    readonly netAmountMicros: string
    readonly coinCostBasisMicros?: string | null
    readonly cryptoCashFee?: boolean
    readonly coinDebit?: { readonly symbol: string; readonly quantityAtoms: string; readonly priceAtoms: string }
    readonly sourceCreatedAt?: string
    readonly firstObservedAt: string
    readonly postedAt: string | null
  },
) => {
  const data: Record<string, unknown> = {
    accountId: input.accountId,
    activityId: input.activityId,
    date: input.feeDate,
    netAmountMicros: input.netAmountMicros,
  }
  if (input.cryptoCashFee === true) data['cryptoCashFee'] = true
  if (input.coinDebit !== undefined) data['coinDebit'] = input.coinDebit
  const readEvidence: Record<string, unknown> = {
    requestId: `req-${input.activityId}`,
    status: 200,
    contentHash: sha256(`ev-${input.accountId}-${input.activityId}`),
    observedAt: input.firstObservedAt,
  }
  if (input.sourceCreatedAt !== undefined) readEvidence['sourceCreatedAt'] = input.sourceCreatedAt
  const contentHash = sha256(`content-${input.accountId}-${input.activityId}`)
  const planHash = sha256(`plan-${input.accountId}-${input.activityId}`)
  return sql`
    INSERT INTO public.broker_fee_accounting (
      account_id, activity_id, fee_date, net_amount_micros, coin_cost_basis_micros,
      data, read_evidence, content_hash, ledger_plan_hash,
      tigerbeetle_cluster_id, tigerbeetle_ledger, first_observed_at, posted_at
    ) VALUES (
      ${input.accountId}, ${input.activityId}, ${input.feeDate}::date, ${input.netAmountMicros},
      ${input.coinCostBasisMicros ?? null},
      ${sql.json(data)}, ${sql.json(readEvidence)}, ${contentHash}, ${planHash},
      1, 1, ${input.firstObservedAt}::timestamptz, ${input.postedAt}
    )
  `
}

const scenarioSuite = Effect.gen(function* () {
  yield* postgresMigrations
  const sql = yield* PgClient.PgClient

  // Scenario 1: Current v59 equities (Dec 23–24, $4.12 total on $397,321.47 notional = 0.1037 bp)
  const v59Account = 'eq-scorecard-v59'
  const otherAccount = 'eq-scorecard-other'
  yield* seedOrderAndFill(sql, {
    accountId: v59Account,
    symbol: 'NVDA',
    orderId: 'v59-dec23-ord',
    fillId: 'v59-dec23-fill',
    side: OrderSide.Buy,
    occurredAt: '2026-12-23T15:30:00.000000000Z',
    quantityAtoms: '1000000000000',
    priceAtoms: '229771500000',
    limitPriceMicros: '229800000',
  })
  yield* seedOrderAndFill(sql, {
    accountId: v59Account,
    symbol: 'QQQ',
    orderId: 'v59-dec24-ord',
    fillId: 'v59-dec24-fill',
    side: OrderSide.Sell,
    occurredAt: '2026-12-24T16:00:00.000000000Z',
    quantityAtoms: '300000000000',
    priceAtoms: '558499900000',
    limitPriceMicros: '558400000',
  })
  yield* seedBrokerFee(sql, {
    accountId: v59Account,
    activityId: 'v59-fee-dec23',
    feeDate: '2026-12-23',
    netAmountMicros: '-2390000',
    firstObservedAt: '2026-12-24T07:52:47.236Z',
    postedAt: '2026-12-24T07:52:49.909Z',
  })
  yield* seedBrokerFee(sql, {
    accountId: v59Account,
    activityId: 'v59-fee-dec24',
    feeDate: '2026-12-24',
    netAmountMicros: '-1730000',
    firstObservedAt: '2026-12-25T07:51:31.200Z',
    postedAt: '2026-12-25T07:51:33.973Z',
  })
  yield* seedBrokerFee(sql, {
    accountId: otherAccount,
    activityId: 'other-fee-dec24',
    feeDate: '2026-12-24',
    netAmountMicros: '-99000000',
    firstObservedAt: '2026-12-25T07:51:31.200Z',
    postedAt: '2026-12-25T07:51:33.973Z',
  })

  const v59Window = yield* readExecutionQuality(sql, '2026-12-24', v59Account, 30)
  const v59Card = Result.getOrThrow(buildScorecard({ intraday: [], executionQuality: v59Window }))
  expect(v59Card.executionQuality).toMatchObject({
    observedSessions: 2,
    firstSession: '2026-12-23',
    lastSession: '2026-12-24',
    summary: {
      totalNotionalMicros: '397321470000',
      totalFillFeeMicros: '0',
      postedFeeDebitMicros: '4120000',
      pendingPostedFeeCount: 0,
      observedFeeMicros: '4120000',
      cryptoCashAccrualsUnverified: false,
      totalFeeMicros: '4120000',
    },
  })
  expect(v59Card.executionQuality?.summary.avgTotalFeeBps).toBeCloseTo((10_000 * 4_120_000) / 397_321_470_000, 8)
  expect(renderScorecardMarkdown(v59Card)).toContain('avg fee 0.1037 bp (direct $0.00, posted $4.12)')

  const v59Dec23Only = yield* readExecutionQuality(sql, '2026-12-23', v59Account, 1)
  expect(v59Dec23Only.postedFees).toEqual([cashOnly('2026-12-23', '2390000')])
  expect(v59Dec23Only.fillSlippage.map((row) => row.sessionDate)).toEqual(['2026-12-23'])

  const v59Dec24Only = yield* readExecutionQuality(sql, '2026-12-24', v59Account, 1)
  expect(v59Dec24Only.postedFees).toEqual([cashOnly('2026-12-24', '1730000')])
  expect(v59Dec24Only.fillSlippage.map((row) => row.sessionDate)).toEqual(['2026-12-24'])

  // Scenario 2A: Reviewer's BTC/USD 03:00Z Dec 24 fill (NY 2026-12-23) with UTC fee_date 2026-12-24
  const btcSingleAccount = 'eq-scorecard-btc-single'
  yield* seedOrderAndFill(sql, {
    accountId: btcSingleAccount,
    symbol: 'BTC/USD',
    orderId: 'btc-single-ord',
    fillId: 'btc-single-fill',
    side: OrderSide.Sell,
    occurredAt: '2026-12-24T03:00:00.000000000Z',
    quantityAtoms: '1000000000',
    priceAtoms: '90000000000000',
    limitPriceMicros: '90000000000',
  })
  const beforeFees = yield* readExecutionQuality(sql, '2026-12-23', btcSingleAccount, 1)
  const beforeFeesCard = Result.getOrThrow(buildScorecard({ intraday: [], executionQuality: beforeFees }))
  expect(beforeFeesCard.executionQuality?.summary).toMatchObject({
    unverifiedFeeDateCount: 1,
    avgTotalFeeBps: null,
    observedFeeMicros: '0',
    cryptoCashAccrualsUnverified: true,
    totalFeeMicros: null,
  })
  yield* seedBrokerFee(sql, {
    accountId: btcSingleAccount,
    activityId: 'btc-single-cfee',
    feeDate: '2026-12-24',
    netAmountMicros: '-2500000',
    cryptoCashFee: true,
    sourceCreatedAt: '2026-12-24T03:00:01.000000000Z',
    firstObservedAt: '2026-12-24T03:05:00.000Z',
    postedAt: '2026-12-24T03:05:01.000Z',
  })

  const btcSingleDec23 = yield* readExecutionQuality(sql, '2026-12-23', btcSingleAccount, 1)
  expect(btcSingleDec23.fillSlippage.map((row) => row.sessionDate)).toEqual(['2026-12-23'])
  expect(btcSingleDec23.postedFees).toEqual([cashOnly('2026-12-23', '2500000', 1)])
  const btcSingleDec24 = yield* readExecutionQuality(sql, '2026-12-24', btcSingleAccount, 1)
  expect(btcSingleDec24.fillSlippage.map((row) => row.sessionDate)).toEqual(['2026-12-23'])
  expect(btcSingleDec24.postedFees).toEqual([cashOnly('2026-12-23', '2500000', 1)])

  // Nanosecond activity timestamps must not round up into the following session.
  yield* seedBrokerFee(sql, {
    accountId: btcSingleAccount,
    activityId: 'btc-midnight-cfee',
    feeDate: '2026-12-24',
    netAmountMicros: '-120000',
    cryptoCashFee: true,
    sourceCreatedAt: '2026-12-24T04:59:59.999999999Z',
    firstObservedAt: '2026-12-24T05:00:00.000Z',
    postedAt: '2026-12-24T05:00:01.000Z',
  })
  const lastInstant = yield* readExecutionQuality(sql, '2026-12-23', btcSingleAccount, 1)
  expect(lastInstant.postedFees?.[0]?.postedFeeDebitMicros).toBe('2620000')

  // Scenario 2B: Two BTC/USD fills (03:00Z = NY Dec 23, 06:00Z = NY Dec 24) -> no future leakage into Dec 23
  const btcTwoAccount = 'eq-scorecard-btc-two'
  yield* seedOrderAndFill(sql, {
    accountId: btcTwoAccount,
    symbol: 'BTC/USD',
    orderId: 'btc-two-ord-1',
    fillId: 'btc-two-fill-1',
    side: OrderSide.Sell,
    occurredAt: '2026-12-24T03:00:00.000000000Z',
    quantityAtoms: '1000000000',
    priceAtoms: '90000000000000',
    limitPriceMicros: '90000000000',
  })
  yield* seedOrderAndFill(sql, {
    accountId: btcTwoAccount,
    symbol: 'BTC/USD',
    orderId: 'btc-two-ord-2',
    fillId: 'btc-two-fill-2',
    side: OrderSide.Sell,
    occurredAt: '2026-12-24T06:00:00.000000000Z',
    quantityAtoms: '1000000000',
    priceAtoms: '91000000000000',
    limitPriceMicros: '91000000000',
  })
  yield* seedBrokerFee(sql, {
    accountId: btcTwoAccount,
    activityId: 'btc-two-cfee-1',
    feeDate: '2026-12-24',
    netAmountMicros: '-2500000',
    cryptoCashFee: true,
    sourceCreatedAt: '2026-12-24T03:00:01.000000000Z',
    firstObservedAt: '2026-12-24T03:05:00.000Z',
    postedAt: '2026-12-24T03:05:01.000Z',
  })
  yield* seedBrokerFee(sql, {
    accountId: btcTwoAccount,
    activityId: 'btc-two-cfee-2',
    feeDate: '2026-12-24',
    netAmountMicros: '-3100000',
    cryptoCashFee: true,
    sourceCreatedAt: '2026-12-24T06:00:01.000000000Z',
    firstObservedAt: '2026-12-24T06:05:00.000Z',
    postedAt: '2026-12-24T06:05:01.000Z',
  })

  const btcTwoDec23 = yield* readExecutionQuality(sql, '2026-12-23', btcTwoAccount, 1)
  expect(btcTwoDec23.fillSlippage).toHaveLength(1)
  expect(btcTwoDec23.fillSlippage[0]?.sessionDate).toBe('2026-12-23')
  expect(btcTwoDec23.postedFees).toEqual([cashOnly('2026-12-23', '2500000', 1)])
  const btcTwoDec24 = yield* readExecutionQuality(sql, '2026-12-24', btcTwoAccount, 1)
  expect(btcTwoDec24.fillSlippage).toHaveLength(1)
  expect(btcTwoDec24.fillSlippage[0]?.sessionDate).toBe('2026-12-24')
  expect(btcTwoDec24.postedFees).toEqual([cashOnly('2026-12-24', '3100000', 1)])

  // Scenario 2C: Legacy pre-0130 crypto fees without sourceCreatedAt
  const legacyCryptoAccount = 'eq-scorecard-legacy-crypto'
  yield* seedBrokerFee(sql, {
    accountId: legacyCryptoAccount,
    activityId: 'legacy-early-obs',
    feeDate: '2026-12-24',
    netAmountMicros: '-1200000',
    cryptoCashFee: true,
    firstObservedAt: '2026-12-24T03:05:00.000Z',
    postedAt: '2026-12-24T03:05:01.000Z',
  })
  yield* seedBrokerFee(sql, {
    accountId: legacyCryptoAccount,
    activityId: 'legacy-next-morning',
    feeDate: '2026-10-16',
    netAmountMicros: '-589180000',
    cryptoCashFee: true,
    firstObservedAt: '2026-10-17T07:10:09.457Z',
    postedAt: '2026-10-17T07:10:19.574Z',
  })
  const legacyCryptoRead = yield* readExecutionQuality(sql, '2026-12-24', legacyCryptoAccount, 30)
  expect(legacyCryptoRead.postedFees).toEqual([
    cashOnly('2026-10-16', '589180000', null),
    cashOnly('2026-12-24', '1200000', null),
  ])

  const earlierRead = yield* readExecutionQuality(sql, '2026-12-23', legacyCryptoAccount, 30)
  expect(earlierRead.postedFees).toEqual(legacyCryptoRead.postedFees.slice(0, 1))

  // Scenario 3: Historical Oct 18–23 mixed-market alignment and delayed CFEE non-displacement
  const histAccount = 'eq-scorecard-hist-oct'
  yield* seedOrderAndFill(sql, {
    accountId: histAccount,
    symbol: 'BTC/USD',
    orderId: 'oct18-ord',
    fillId: 'oct18-fill',
    side: OrderSide.Sell,
    occurredAt: '2026-10-19T01:00:00.000000000Z',
    quantityAtoms: '1000000000',
    priceAtoms: '68000000000000',
    limitPriceMicros: '68000000000',
  })
  yield* seedOrderAndFill(sql, {
    accountId: histAccount,
    symbol: 'ETH/USD',
    orderId: 'oct19-ord',
    fillId: 'oct19-fill',
    side: OrderSide.Sell,
    occurredAt: '2026-10-19T08:00:00.000000000Z',
    quantityAtoms: '10000000000',
    priceAtoms: '2600000000000',
    limitPriceMicros: '2600000000',
  })
  yield* seedOrderAndFill(sql, {
    accountId: histAccount,
    symbol: 'ETH/USD',
    orderId: 'oct22-ord',
    fillId: 'oct22-fill',
    side: OrderSide.Sell,
    occurredAt: '2026-10-23T02:30:00.000000000Z',
    quantityAtoms: '10000000000',
    priceAtoms: '2500000000000',
    limitPriceMicros: '2500000000',
  })
  yield* seedBrokerFee(sql, {
    accountId: histAccount,
    activityId: 'oct18-cfee',
    feeDate: '2026-10-19',
    netAmountMicros: '-955810000',
    cryptoCashFee: true,
    sourceCreatedAt: '2026-10-19T01:00:01.000000000Z',
    firstObservedAt: '2026-10-20T16:58:59.399Z',
    postedAt: '2026-10-20T16:59:38.119Z',
  })
  yield* seedBrokerFee(sql, {
    accountId: histAccount,
    activityId: 'oct19-cfee',
    feeDate: '2026-10-19',
    netAmountMicros: '-327540000',
    cryptoCashFee: true,
    sourceCreatedAt: '2026-10-19T08:00:01.000000000Z',
    firstObservedAt: '2026-10-20T16:58:59.399Z',
    postedAt: '2026-10-20T16:59:38.114Z',
  })
  yield* seedBrokerFee(sql, {
    accountId: histAccount,
    activityId: 'oct22-evening-cfee',
    feeDate: '2026-10-23',
    netAmountMicros: '-67830000',
    cryptoCashFee: true,
    sourceCreatedAt: '2026-10-23T02:30:01.000000000Z',
    firstObservedAt: '2026-10-23T07:10:43.030Z',
    postedAt: '2026-10-23T07:11:01.214Z',
  })
  yield* seedBrokerFee(sql, {
    accountId: histAccount,
    activityId: 'oct23-delayed-cfee',
    feeDate: '2026-10-23',
    netAmountMicros: '-150390000',
    cryptoCashFee: true,
    sourceCreatedAt: '2026-10-23T04:15:00.000000000Z',
    firstObservedAt: '2026-10-23T07:10:43.030Z',
    postedAt: '2026-10-23T07:11:01.226Z',
  })

  const histFull = yield* readExecutionQuality(sql, '2026-10-23', histAccount, 30)
  expect(histFull.postedFees).toEqual([
    cashOnly('2026-10-18', '955810000', 1),
    cashOnly('2026-10-19', '327540000', 1),
    cashOnly('2026-10-22', '67830000', 1),
    cashOnly('2026-10-23', '150390000', 1),
  ])
  const histOct23OneSession = yield* readExecutionQuality(sql, '2026-10-23', histAccount, 1)
  expect(histOct23OneSession.fillSlippage.map((row) => row.sessionDate)).toEqual(['2026-10-22'])
  expect(histOct23OneSession.postedFees).toEqual([
    cashOnly('2026-10-22', '67830000', 1),
    cashOnly('2026-10-23', '150390000', 1),
  ])
  const histOct23Card = Result.getOrThrow(buildScorecard({ intraday: [], executionQuality: histOct23OneSession }))
  expect(histOct23Card.executionQuality).toMatchObject({
    windowSessions: 1,
    observedSessions: 1,
    firstSession: '2026-10-22',
    lastSession: '2026-10-22',
    summary: {
      postedFeeDebitMicros: '218220000',
      unverifiedFeeDateCount: 1,
      observedFeeMicros: '218220000',
      totalFeeMicros: null,
    },
  })
  expect(renderScorecardMarkdown(histOct23Card)).toContain('Execution quality (1/1 sessions):')

  const histOct22OneSession = yield* readExecutionQuality(sql, '2026-10-22', histAccount, 1)
  expect(histOct22OneSession.postedFees).toEqual([cashOnly('2026-10-22', '67830000', 1)])

  // Scenario 4: Observation/posting cutoff at transaction_timestamp()
  const cutoffAccount = 'eq-scorecard-cutoff'
  yield* seedOrderAndFill(sql, {
    accountId: cutoffAccount,
    symbol: 'AAPL',
    orderId: 'cutoff-ord',
    fillId: 'cutoff-fill',
    side: OrderSide.Buy,
    occurredAt: '2026-12-23T15:00:00.000000000Z',
    quantityAtoms: '1000000000',
    priceAtoms: '200000000000',
    limitPriceMicros: '200000000',
  })
  yield* seedBrokerFee(sql, {
    accountId: cutoffAccount,
    activityId: 'cutoff-posted',
    feeDate: '2026-12-23',
    netAmountMicros: '-1000000',
    firstObservedAt: '2026-12-24T07:50:00.000Z',
    postedAt: '2026-12-24T07:50:01.000Z',
  })
  yield* seedBrokerFee(sql, {
    accountId: cutoffAccount,
    activityId: 'cutoff-null-posted',
    feeDate: '2026-12-23',
    netAmountMicros: '-2000000',
    firstObservedAt: '2026-12-24T07:50:00.000Z',
    postedAt: null,
  })
  yield* seedBrokerFee(sql, {
    accountId: cutoffAccount,
    activityId: 'cutoff-future-posted',
    feeDate: '2026-12-23',
    netAmountMicros: '-3000000',
    firstObservedAt: '2026-12-24T07:50:00.000Z',
    postedAt: '2999-01-01T00:00:00.000Z',
  })
  yield* seedBrokerFee(sql, {
    accountId: cutoffAccount,
    activityId: 'cutoff-future-observed',
    feeDate: '2026-12-23',
    netAmountMicros: '-4000000',
    firstObservedAt: '2999-01-01T00:00:00.000Z',
    postedAt: '2999-01-01T00:00:01.000Z',
  })
  const cutoffRead = yield* readExecutionQuality(sql, '2026-12-24', cutoffAccount, 30)
  expect(cutoffRead.postedFees).toEqual([cashOnly('2026-12-23', '1000000', 0, 2)])

  // A residual coin debit also appears in broker_inventory_debits. Count it once,
  // honor the source date across midnight, and leave future or pending postings out.
  const coinAccount = 'eq-scorecard-residual-coin'
  for (const [activityId, postedAt] of [
    ['first', '2026-12-24T07:00:01.000Z'],
    ['second', '2026-12-24T07:00:01.000Z'],
    ['pending', null],
    ['future', '2999-01-01T00:00:00.000Z'],
  ] as const) {
    yield* seedBrokerFee(sql, {
      accountId: coinAccount,
      activityId,
      feeDate: '2026-12-24',
      netAmountMicros: '0',
      coinCostBasisMicros: '200392',
      coinDebit: { symbol: 'ETH/USD', quantityAtoms: '82625', priceAtoms: '2425310000000' },
      sourceCreatedAt: '2026-12-24T03:00:00.000000000Z',
      firstObservedAt: '2026-12-24T07:00:00.000Z',
      postedAt,
    })
  }
  const residualRead = yield* readExecutionQuality(sql, '2026-12-24', coinAccount)
  expect(residualRead.postedFees).toEqual([{ ...cashOnly('2026-12-23', '0', 4, 2), postedCoinCostMicros: '400784' }])
  const residualCard = Result.getOrThrow(buildScorecard({ intraday: [], executionQuality: residualRead }))
  expect(residualCard.executionQuality?.summary).toMatchObject({
    observedFeeMicros: '400784',
    cryptoCashAccrualsUnverified: true,
    totalFeeMicros: null,
    avgTotalFeeBps: null,
  })
  expect(renderScorecardMarkdown(residualCard)).toContain('coin inventory $0.40')
  expect((yield* readExecutionQuality(sql, '2026-12-24', v59Account, 1)).postedFees).toEqual(v59Dec24Only.postedFees)

  // Scenario 5: Fee-only account fallback (no fills/orders)
  const feeOnlyAccount = 'eq-scorecard-fee-only'
  yield* seedBrokerFee(sql, {
    accountId: feeOnlyAccount,
    activityId: 'fee-only-row',
    feeDate: '2026-10-23',
    netAmountMicros: '-218220000',
    firstObservedAt: '2026-10-24T07:50:00.000Z',
    postedAt: '2026-10-24T07:50:01.000Z',
  })
  const feeOnlyRead = yield* readExecutionQuality(sql, '2026-10-23', feeOnlyAccount, 30)
  expect(feeOnlyRead.fillSlippage).toEqual([])
  expect(feeOnlyRead.orderChurn).toEqual([])
  expect(feeOnlyRead.postedFees).toEqual([cashOnly('2026-10-23', '218220000')])
  const feeOnlyCard = Result.getOrThrow(buildScorecard({ intraday: [], executionQuality: feeOnlyRead }))
  expect(feeOnlyCard.executionQuality).toMatchObject({
    observedSessions: 1,
    firstSession: '2026-10-23',
    lastSession: '2026-10-23',
    summary: {
      totalNotionalMicros: '0',
      postedFeeDebitMicros: '218220000',
      unverifiedFeeDateCount: 1,
      observedFeeMicros: '218220000',
      totalFeeMicros: null,
      avgTotalFeeBps: null,
    },
  })
})

postgresTest(
  'readExecutionQuality aligns equity/crypto NY dates, prevents window displacement, and gates future observations',
  () => Effect.runPromise(provideTestLayer(scenarioSuite, testLayer())),
  60_000,
)
