import { describe, expect, test } from 'bun:test'

import { DateTime, Result } from 'effect'

import { AccountingInventorySide, prepareAccounting } from '../accounting/domain'
import { prepareCashSettlement } from '../accounting/cash-settlement'
import { prepareFeeAccrual, type FeeAccrual } from '../accounting/fee-accrual'
import type { AccountingTransaction } from '../accounting/schema'
import { planAccountingReceipt } from '../execution/store-decisions'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import { orderRequestBody } from '../broker/alpaca-mutations/decisions'
import { MutationEventType } from '../execution/mutations/model'
import { canonicalHashV1Result } from '../hash'
import {
  AccountStatus,
  Authority,
  DiscrepancyKind,
  IntentState,
  KillState,
  OrderSide,
  OrderStatus,
  OrderType,
  ReconciliationStatus,
  TerminalOutcome,
  TimeInForce,
  type AccountSnapshot,
  type AccountingReceipt,
  type Fill,
  type Order,
  type Position,
} from '../execution/contracts'
import { partitionBrokerOrders, reconciledStateHash, type IntentExpectation } from './broker-model'
import { compareOrders, hasActiveSubmitLease } from './broker-order-comparison'
import {
  canonicalAccountingReceiptMaterial,
  compareOpeningCash,
  decideReconciliation,
  projectIntentExpectations,
  reconciliationAlgebraFailureDetails,
  riskContextFromRow,
  validateReconciliationReadback,
  makeAccountingReceiptVerifier,
  makeAccountingHistoryVerifier,
  type ReconciliationAlgebraFailure,
  type RiskContextRow,
} from './algebra'

const sqlTimestamp = (value: string): Date => DateTime.toDateUtc(DateTime.makeUnsafe(value))
const invalidSqlTimestamp = (): Date => {
  const value = Object.create(Date.prototype) as Date
  Object.defineProperty(value, 'getTime', { value: () => Number.NaN })
  return value
}

const successOf = <A>(result: Result.Result<A, ReconciliationAlgebraFailure>): A => {
  expect(Result.isSuccess(result)).toBe(true)
  if (Result.isFailure(result)) throw new Error(`expected success, received ${result.failure._tag}`)
  return result.success
}

const failureOf = <A>(result: Result.Result<A, ReconciliationAlgebraFailure>): ReconciliationAlgebraFailure => {
  expect(Result.isFailure(result)).toBe(true)
  if (Result.isSuccess(result)) throw new Error('expected failure')
  return result.failure
}

const hash = (value: string): string => Result.getOrThrow(canonicalHashV1Result({ value }))
const accountId = 'paper-account'
const openingObservedAt = '2026-07-22T15:29:59.000Z'
const observedAt = '2026-07-22T15:30:00.000Z'
const reconciledAt = '2026-07-22T15:30:01.000Z'
const tigerBeetle = { clusterId: 1n, ledger: 1 }

const fill: Fill = {
  schemaVersion: 'bayn.fill.v2',
  accountId,
  fillId: 'fill-1',
  brokerOrderId: 'broker-order-1',
  clientOrderId: 'bayn-order-1',
  intentId: hash('intent-1'),
  symbol: 'NVDA',
  side: OrderSide.Buy,
  quantityAtoms: '1000000000',
  priceAtoms: '100000000000',
  feeMicros: '0',
  occurredAt: observedAt,
}

const preparedResult = prepareAccounting(hash('broker-event-1'), fill, { quantityAtoms: '0', costMicros: '0' }, 1)
if (Result.isFailure(preparedResult)) {
  throw new Error(`accounting fixture failed: ${preparedResult.failure._tag}`)
}
const prepared = preparedResult.success
const postedMicros = prepared.ledger.transfers.reduce((sum, transfer) => sum + transfer.amount, 0n).toString()
const receiptMaterial = {
  schemaVersion: 'bayn.paper-accounting-receipt.v1' as const,
  ...(fill.intentId === undefined ? {} : { intentId: fill.intentId }),
  brokerEventId: prepared.transaction.brokerEventId,
  tigerBeetleClusterId: tigerBeetle.clusterId.toString(),
  tigerBeetleLedger: tigerBeetle.ledger,
  accountIds: prepared.ledger.accounts.map((account) => account.id.toString()),
  transferIds: prepared.ledger.transfers.map((transfer) => transfer.id.toString()),
  debitMicros: postedMicros,
  creditMicros: postedMicros,
}
const receipt: AccountingReceipt = {
  ...receiptMaterial,
  receiptId: hash('receipt-1'),
  contentHash: Result.getOrThrow(canonicalHashV1Result(receiptMaterial)),
  recordedAt: observedAt,
}

const account: AccountSnapshot = {
  schemaVersion: 'bayn.paper-account-snapshot.v2',
  cryptoFeeTier: null,
  accountId,
  status: AccountStatus.Active,
  currency: 'USD',
  cashMicros: '900000000',
  equityMicros: '1000000000',
  buyingPowerMicros: '900000000',
  observedAt,
}

const fillPriceMicros = (BigInt(fill.priceAtoms) / 1000n).toString()

const position: Position = {
  schemaVersion: 'bayn.position.v2',
  costBasisMicros: ((BigInt(fill.quantityAtoms) * BigInt(fillPriceMicros)) / 1_000_000_000n).toString(),
  accountId,
  symbol: fill.symbol,
  quantityAtoms: fill.quantityAtoms,
  averageEntryPriceMicros: fillPriceMicros,
  marketPriceMicros: fillPriceMicros,
  marketValueMicros: fillPriceMicros,
  unrealizedPnlMicros: '0',
  observedAt,
}

const order: Order = {
  schemaVersion: 'bayn.order.v3',
  accountId,
  brokerOrderId: fill.brokerOrderId,
  clientOrderId: fill.clientOrderId,
  ...(fill.intentId === undefined ? {} : { intentId: fill.intentId }),
  symbol: fill.symbol,
  side: fill.side,
  orderType: OrderType.Limit,
  limitPriceMicros: fillPriceMicros,
  timeInForce: TimeInForce.Day as const,
  quantityAtoms: fill.quantityAtoms,
  filledQuantityAtoms: fill.quantityAtoms,
  status: OrderStatus.Filled,
  observedAt,
}

const requestIntent = {
  clientOrderId: fill.clientOrderId,
  notionalLimitMicros: fillPriceMicros,
  limitPriceMicros: fillPriceMicros,
  orderType: OrderType.Limit,
  quantityAtoms: fill.quantityAtoms,
  side: fill.side,
  symbol: fill.symbol,
  timeInForce: TimeInForce.Day as const,
} as const

const currentSubmitRequestHash = Result.getOrThrow(
  canonicalHashV1Result(Result.getOrThrow(orderRequestBody(requestIntent))),
)
const historicalGtcSubmitRequestHash = Result.getOrThrow(
  canonicalHashV1Result({
    symbol: requestIntent.symbol,
    qty: '1',
    type: 'market',
    side: 'buy',
    time_in_force: 'gtc',
    client_order_id: requestIntent.clientOrderId,
    extended_hours: false,
  }),
)

const intentRow = {
  intent_id: fill.intentId ?? hash('missing-intent'),
  client_order_id: fill.clientOrderId,
  symbol: fill.symbol,
  side: fill.side,
  order_type: OrderType.Limit,
  time_in_force: order.timeInForce,
  quantity_atoms: fill.quantityAtoms,
  notional_limit_micros: fillPriceMicros,
  state: IntentState.Terminal,
  terminal_outcome: TerminalOutcome.Filled,
  broker_order_id: fill.brokerOrderId,
  mutation_operation: MutationOperation.Submit,
  mutation_event_type: MutationEventType.SubmitAccepted,
  mutation_occurred_at: observedAt,
  submit_request_hash: currentSubmitRequestHash,
  submit_request_body: Result.getOrThrow(orderRequestBody(requestIntent)),
} as const

const comparisonInput = (status: AccountStatus = AccountStatus.Active): Parameters<typeof compareOpeningCash>[0] => {
  const intentProjection = successOf(projectIntentExpectations([intentRow]))
  const accounting = successOf(makeAccountingReceiptVerifier({ tigerBeetle })([prepared], [receipt]))
  const durableFills = [
    {
      fillId: fill.fillId,
      brokerOrderId: fill.brokerOrderId,
      accounted: accounting.exactReceipts.get(prepared.transaction.brokerEventId) === true,
    },
  ]
  const projectedPositions = [
    {
      symbol: position.symbol,
      quantityAtoms: position.quantityAtoms,
      costBasisMicros: prepared.transaction.costBasisMicros,
    },
  ]
  return {
    accountId,
    openingCash: { cash_micros: '1000000000', observed_at: openingObservedAt },
    transactions: [prepared.transaction],
    fillExecutionTimes: new Map([[prepared.transaction.brokerEventId, `${observedAt.slice(0, -1)}000000Z`]]),
    receipts: [receipt],
    ledgerExact: true,
    brokerFeeAccruals: [],
    cashReportingOffsetMicros: '0',
    cashSettlementDeltaMicros: '0',
    brokerCashSettlements: [],
    brokerFeeCashDeltaMicros: '0',
    snapshot: {
      cashReportingQuantumMicros: '1',
      account: { ...account, status },
      positions: [position],
      positionsObservedAt: observedAt,
      orders: [order],
      ordersObservedAt: observedAt,
      fills: [fill],
      valuation: {
        schemaVersion: 'bayn.paper-valuation.v1',
        valuationId: hash('valuation-1'),
        accountId,
        sourceHash: hash('valuation-source'),
        cashMicros: account.cashMicros,
        longMarketValueMicros: position.marketValueMicros,
        shortMarketValueMicros: '0',
        equityMicros: account.equityMicros,
        asOf: observedAt,
      },
      reconciledAt,
    },
    intents: intentProjection.intents,
    durableFills,
    projectedPositions,
  }
}

const makeComparison = (status: AccountStatus = AccountStatus.Active) =>
  successOf(compareOpeningCash(comparisonInput(status)))

const emptyRiskRow = (): RiskContextRow => ({
  trading_date: '2026-07-22',
  authority_schema_version: null,
  authority_generation_hash: null,
  authority_maximum: null,
  authority_effective: null,
  authority_kill: null,
  authority_reason: null,
  authority_version: null,
  authority_updated_at: null,
  authority_observed_at: null,
  daily_traded_notional_micros: '0',
  day_start_equity_micros: '1000000000',
  peak_equity_micros: '1000000000',
})

describe('PostgreSQL reconciliation algebra', () => {
  test('posted per-fill cash rounding restores exact cash while an unexplained cent still blocks', () => {
    const input = comparisonInput()
    const preciseFill = { ...fill, symbol: 'BTC/USD', priceAtoms: '100004900000' }
    const precise = Result.getOrThrow(
      prepareAccounting(
        hash('precise-crypto-fill'),
        preciseFill,
        { quantityAtoms: '0', costMicros: '0' },
        tigerBeetle.ledger,
      ),
    )
    const preciseReceipt = {
      ...Result.getOrThrow(planAccountingReceipt(precise, tigerBeetle.clusterId.toString(), tigerBeetle.ledger)),
      recordedAt: observedAt,
    }
    const settlement = Result.getOrThrow(
      prepareCashSettlement(
        {
          schemaVersion: 'bayn.broker-cash-settlement.v1',
          accountId,
          transactionId: precise.transaction.transactionId,
          transactionContentHash: precise.transaction.contentHash,
          brokerEventId: precise.transaction.brokerEventId,
          cashDeltaMicros: precise.transaction.cashDeltaMicros,
          cashReportingQuantumMicros: '10000',
          precisionAccountEventId: hash('cash-precision'),
          observedAt,
          occurredAt: observedAt,
        },
        tigerBeetle.ledger,
      ),
    )
    const cash = (
      BigInt(input.openingCash.cash_micros) +
      BigInt(precise.transaction.cashDeltaMicros) +
      BigInt(settlement.roundingDeltaMicros)
    ).toString()
    const precisePosition = {
      ...position,
      symbol: preciseFill.symbol,
      costBasisMicros: precise.transaction.costBasisMicros,
      averageEntryPriceMicros: '100004900',
      marketPriceMicros: '100004900',
      marketValueMicros: '100004900',
    }
    const snapshot = {
      ...input.snapshot,
      positions: [precisePosition],
      fills: [preciseFill],
      orders: [],
      account: {
        ...input.snapshot.account,
        cashMicros: cash,
        equityMicros: (BigInt(cash) + BigInt(precisePosition.marketValueMicros)).toString(),
      },
      valuation: {
        ...input.snapshot.valuation,
        cashMicros: cash,
        longMarketValueMicros: precisePosition.marketValueMicros,
        equityMicros: (BigInt(cash) + BigInt(precisePosition.marketValueMicros)).toString(),
      },
    }
    const preciseInput = {
      ...input,
      snapshot,
      intents: [],
      transactions: [precise.transaction],
      receipts: [preciseReceipt],
      projectedPositions: [
        {
          symbol: preciseFill.symbol,
          quantityAtoms: preciseFill.quantityAtoms,
          costBasisMicros: precise.transaction.costBasisMicros,
        },
      ],
    }
    const missing = successOf(compareOpeningCash(preciseInput))
    expect(missing.comparison.metrics.cashDifferenceMicros).toBe(settlement.roundingDeltaMicros)
    const fixedInput = {
      ...preciseInput,
      cashSettlementDeltaMicros: settlement.roundingDeltaMicros,
      brokerCashSettlements: [settlement.data],
    }
    const fixed = successOf(compareOpeningCash(fixedInput))
    expect(fixed.comparison.discrepancies).toEqual([])
    expect(fixed.accountingHash).not.toBe(missing.accountingHash)
    const extraCent = (BigInt(cash) + 10000n).toString()
    const unexplained = successOf(
      compareOpeningCash({
        ...fixedInput,
        snapshot: {
          ...snapshot,
          account: { ...snapshot.account, cashMicros: extraCent },
          valuation: { ...snapshot.valuation, cashMicros: extraCent },
        },
      }),
    )
    expect(unexplained.comparison.metrics.cashDifferenceMicros).toBe('10000')
    expect(unexplained.comparison.discrepancies.some((discrepancy) => discrepancy.kind === 'CASH')).toBe(true)
  })

  test('includes separate broker fee activities in exact cash and the accounting identity', () => {
    const input = comparisonInput()
    const cash = (BigInt(input.snapshot.account.cashMicros) - 230000n).toString()
    const snapshot = {
      ...input.snapshot,
      account: { ...input.snapshot.account, cashMicros: cash },
      valuation: { ...input.snapshot.valuation, cashMicros: cash },
    }
    const fees = ['-210000', '-10000', '-10000'].map((netAmountMicros, index) => ({
      accountId,
      activityId: `fee-${index}`,
      date: '2026-07-22',
      netAmountMicros,
    }))
    const missing = successOf(compareOpeningCash({ ...input, snapshot }))
    const exact = successOf(compareOpeningCash({ ...input, snapshot, fees, brokerFeeCashDeltaMicros: '-230000' }))
    expect(missing.comparison.discrepancies.some((item) => item.kind === 'CASH')).toBe(true)
    expect(exact.comparison.discrepancies).toEqual([])
    expect(exact.accountingHash).not.toBe(missing.accountingHash)
  })

  test('keeps fee cash discrepant until a later account observation reflects the same fees', () => {
    const input = comparisonInput()
    const beforeFees = successOf(compareOpeningCash(input))
    expect(beforeFees.comparison.discrepancies).toEqual([])
    const fees = ['-10000', '-5720000'].map((netAmountMicros, index) => ({
      accountId,
      activityId: `delayed-fee-${index}`,
      date: '2026-07-22',
      netAmountMicros,
    }))
    const compareObservation = (cashMicros: string, at: string) => {
      const cashChange = BigInt(cashMicros) - BigInt(input.snapshot.account.cashMicros)
      const equityMicros = (BigInt(input.snapshot.account.equityMicros) + cashChange).toString()
      return successOf(
        compareOpeningCash({
          ...input,
          fees: fees.map((fee) => ({ ...fee })),
          brokerFeeCashDeltaMicros: '-5730000',
          snapshot: {
            ...input.snapshot,
            account: { ...input.snapshot.account, cashMicros, equityMicros, observedAt: at },
            valuation: { ...input.snapshot.valuation, cashMicros, equityMicros, asOf: at },
            reconciledAt: at,
          },
        }),
      )
    }
    const unchangedCash = input.snapshot.account.cashMicros
    const arrival = compareObservation(unchangedCash, '2026-07-22T15:31:00.000Z')
    expect(arrival.comparison.metrics.cashDifferenceMicros).toBe('5730000')
    expect(arrival.comparison.discrepancies.map((item) => item.kind)).toEqual([DiscrepancyKind.Cash])
    expect(arrival.accountingHash).not.toBe(beforeFees.accountingHash)

    const repeated = compareObservation(unchangedCash, '2026-07-22T15:32:00.000Z')
    expect(repeated.comparison.metrics.cashDifferenceMicros).toBe('5730000')
    expect(repeated.comparison.discrepancies.map((item) => item.kind)).toEqual([DiscrepancyKind.Cash])
    expect(repeated.accountingHash).toBe(arrival.accountingHash)

    const debitedCash = (BigInt(unchangedCash) - 5730000n).toString()
    const settled = compareObservation(debitedCash, '2026-07-22T15:33:00.000Z')
    expect(settled.comparison.metrics.cashDifferenceMicros).toBe('0')
    expect(settled.comparison.discrepancies).toEqual([])
    expect(settled.accountingHash).toBe(arrival.accountingHash)

    const shortDebit = compareObservation((BigInt(debitedCash) + 10000n).toString(), '2026-07-22T15:33:00.000Z')
    expect(shortDebit.comparison.metrics.cashDifferenceMicros).toBe('10000')
    expect(shortDebit.comparison.discrepancies.map((item) => item.kind)).toEqual([DiscrepancyKind.Cash])
    expect(shortDebit.accountingHash).toBe(arrival.accountingHash)
  })

  test('rejects fee history that predates the opening cash baseline', () => {
    const input = comparisonInput()
    const result = compareOpeningCash({
      ...input,
      fees: [{ accountId, activityId: 'old-fee', date: '2026-07-01', netAmountMicros: '-230000' }],
    })
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result))
      expect(result.failure).toMatchObject({ _tag: 'BrokerFeePredatesOpeningCash', activityId: 'old-fee' })
  })

  test('projects intent uncertainty without Effects', () => {
    const projection = successOf(
      projectIntentExpectations([
        {
          ...intentRow,
          state: IntentState.Acknowledged,
          terminal_outcome: null,
          mutation_operation: MutationOperation.Cancel,
          mutation_event_type: MutationEventType.RecoveryFound,
        },
        intentRow,
      ]),
    )

    expect(projection.unknownMutationCount).toBe(1)
    expect(projection.intents[0]).toMatchObject({ intentId: fill.intentId, unknownSince: observedAt })
    expect(projection.intents[1]?.unknownSince).toBeUndefined()
  })

  test('projects only the hash-bound recorded submit body without guessing a wire format', () => {
    const limit = Result.getOrThrow(orderRequestBody(requestIntent))
    const { limit_price: _limitPrice, ...terms } = limit
    const market = { ...terms, type: 'market', extended_hours: false }
    const recorded = [market, limit].map((body) => ({
      ...intentRow,
      submit_request_hash: Result.getOrThrow(canonicalHashV1Result(body)),
      submit_request_body: body,
    }))
    const projection = successOf(projectIntentExpectations(recorded))
    expect(projection.intents[0]).toMatchObject({
      submittedOrderType: OrderType.Market,
      submittedQuantityAtoms: fill.quantityAtoms,
    })
    expect(projection.intents[1]).toMatchObject({
      submittedOrderType: OrderType.Limit,
      submittedQuantityAtoms: fill.quantityAtoms,
      submittedLimitPriceMicros: fillPriceMicros,
    })
    expect(Result.isFailure(projectIntentExpectations([{ ...intentRow, submit_request_body: undefined }]))).toBe(true)
    expect(
      Result.isFailure(projectIntentExpectations([{ ...intentRow, submit_request_body: { ...market, qty: '2' } }])),
    ).toBe(true)
  })

  test('reads an explicitly recorded duration without reconstructing an executable request', () => {
    const projection = successOf(
      projectIntentExpectations([
        {
          ...intentRow,
          time_in_force: TimeInForce.GoodUntilCanceled,
          submit_request_hash: historicalGtcSubmitRequestHash,
          submit_request_body: {
            symbol: requestIntent.symbol,
            qty: '1',
            type: 'market',
            side: 'buy',
            time_in_force: 'gtc',
            client_order_id: requestIntent.clientOrderId,
            extended_hours: false,
          },
        },
      ]),
    )

    expect(projection.intents).toHaveLength(1)
    expect(projection.intents[0]).toMatchObject({
      submittedOrderType: OrderType.Market,
      submittedQuantityAtoms: fill.quantityAtoms,
      timeInForce: TimeInForce.GoodUntilCanceled,
    })
  })

  test('verifies ledger plans, receipt material, and exact accounting bindings', () => {
    const verify = makeAccountingReceiptVerifier({ tigerBeetle })
    const verification = successOf(verify([prepared], [receipt]))

    expect(verification.plans).toEqual([prepared.ledger])
    expect(verification.exactReceipts.get(prepared.transaction.brokerEventId)).toBe(true)
    expect(canonicalAccountingReceiptMaterial(receipt)).toEqual(receiptMaterial)
    expect(Result.getOrThrow(canonicalHashV1Result(canonicalAccountingReceiptMaterial(receipt)))).toBe(
      receipt.contentHash,
    )

    const inexact = successOf(verify([prepared], [{ ...receipt, contentHash: hash('wrong-receipt-content') }]))
    expect(inexact.exactReceipts.get(prepared.transaction.brokerEventId)).toBe(false)
  })

  test('rejects a changed receipt whose previous hash was verified', () => {
    const verify = makeAccountingReceiptVerifier({ tigerBeetle })
    const accounting = {
      ...prepared,
      ledger: { ...prepared.ledger, accounts: prepared.ledger.accounts.map((account) => ({ ...account })) },
    }
    const changed = { ...receipt, accountIds: [...receipt.accountIds] }
    const brokerEventId = accounting.transaction.brokerEventId
    const firstAccount = accounting.ledger.accounts[0]
    if (firstAccount === undefined) throw new Error('The fixture must include a ledger account')
    expect(successOf(verify([accounting], [changed])).exactReceipts.get(brokerEventId)).toBe(true)

    firstAccount.id += 1n
    changed.accountIds[0] = firstAccount.id.toString()
    expect(successOf(verify([accounting], [changed])).exactReceipts.get(brokerEventId)).toBe(false)
    expect(successOf(verify([accounting], [])).exactReceipts.get(brokerEventId)).toBe(false)
  })

  test('rejects duplicate receipt broker events before ledger planning', () => {
    const verify = makeAccountingReceiptVerifier({ tigerBeetle })
    const conflictingReceipt: AccountingReceipt = {
      ...receipt,
      receiptId: hash('duplicate-receipt'),
      contentHash: hash('conflicting-receipt-content'),
    }
    const duplicateReceipts = [conflictingReceipt, receipt]
    const failure = failureOf(verify([prepared], duplicateReceipts))

    expect(failure).toEqual({
      _tag: 'DuplicateReceiptBrokerEvent',
      brokerEventId: prepared.transaction.brokerEventId,
    })
    expect(
      failureOf(
        verify(
          [{ ...prepared, transaction: { ...prepared.transaction, contentHash: hash('invalid-transaction-content') } }],
          duplicateReceipts,
        ),
      ),
    ).toEqual(failure)
    expect(reconciliationAlgebraFailureDetails(failure)).toEqual({
      failure: 'invariant',
      message: `duplicate accounting receipt broker event ${prepared.transaction.brokerEventId}`,
      cause: failure,
    })
  })

  test('verifies fill economics and the stored transaction once before receipt verification', () => {
    const source = { transaction: prepared.transaction, fill, prior: { quantityAtoms: '0', costMicros: '0' } }
    const verify = makeAccountingHistoryVerifier(tigerBeetle.ledger)
    expect(successOf(verify([source]))).toEqual([prepared])
    const { contentHash: _contentHash, ...changedMaterial } = { ...prepared.transaction, feeMicros: '1' }
    for (const changed of [
      { ...source, transaction: { ...prepared.transaction, contentHash: hash('invalid-transaction-content') } },
      { ...source, fill: { ...fill, quantityAtoms: '2000000000' } },
      { ...source, transaction: { ...prepared.transaction, ledgerPlanHash: hash('changed-ledger') } },
      {
        ...source,
        transaction: {
          ...changedMaterial,
          contentHash: Result.getOrThrow(canonicalHashV1Result(changedMaterial)),
        },
      },
    ]) {
      const failure = failureOf(verify([changed]))
      expect(failure).toEqual({
        _tag: 'AccountingTransactionMismatch',
        transactionId: prepared.transaction.transactionId,
        brokerEventId: prepared.transaction.brokerEventId,
      })
      expect(reconciliationAlgebraFailureDetails(failure).failure).toBe('invariant')
    }
  })

  test('rejects tampering with every stored transaction field', () => {
    const verify = makeAccountingHistoryVerifier(tigerBeetle.ledger)
    for (const [field, value] of Object.entries(prepared.transaction)) {
      const transaction = { ...prepared.transaction }
      Object.defineProperty(transaction, field, {
        value: /^[0-9a-f]{64}$/.test(value) ? hash(`tampered-${field}`) : `${value}-tampered`,
        enumerable: true,
      })
      expect(failureOf(verify([{ transaction, fill, prior: { quantityAtoms: '0', costMicros: '0' } }]))._tag).toBe(
        'AccountingTransactionMismatch',
      )
    }
  })

  test('retains detached inputs and immutable plans only for the last verified cut', () => {
    const input = {
      transaction: { ...prepared.transaction },
      fill: { ...fill },
      prior: { quantityAtoms: '0', costMicros: '0' },
    }
    const verify = makeAccountingHistoryVerifier(tigerBeetle.ledger)
    const [first] = successOf(verify([input]))
    expect(first).toBeDefined()
    if (first === undefined) throw new Error('expected a verified accounting row')
    expect(Reflect.set(first.ledger.transfers[0] ?? {}, 'amount', 0n)).toBe(false)

    input.transaction.contentHash = hash('tampered-input')
    expect(failureOf(verify([input]))._tag).toBe('AccountingTransactionMismatch')
    const original = { ...input, transaction: prepared.transaction }
    expect(successOf(verify([original]))[0]).toBe(first)
    expect(successOf(verify([]))).toEqual([])
    expect(successOf(verify([original]))[0]).not.toBe(first)
  })

  test('compares opening cash and binds the current fee accrual accounting identity', () => {
    const result = makeComparison()

    expect(result.accountingHash).toBe(
      Result.getOrThrow(
        canonicalHashV1Result({
          schemaVersion: 'bayn.accounting-state.v4',
          cashReportingQuantumMicros: '1',
          accountId,
          openingCash: { cash_micros: '1000000000', observed_at: openingObservedAt },
          transactions: [prepared.transaction],
          receipts: [receipt],
          ledgerExact: true,
          brokerFeeAccruals: [],
          cashReportingOffsetMicros: '0',
          cashSettlementDeltaMicros: '0',
          brokerCashSettlements: [],
          brokerFeeCashDeltaMicros: '0',
        }),
      ),
    )
    expect(result.comparison.discrepancies).toEqual([])
    expect(result.comparison.metrics).toMatchObject({
      accountingExact: true,
      cashDifferenceMicros: '0',
      positionDifferenceMicros: '0',
      equityDifferenceMicros: '0',
    })
  })

  test('cash reconciliation carries a witnessed reporting residual across a later buy without a cent tolerance', () => {
    const input = comparisonInput()
    const currentCash = '99796960000'
    const compare = (offset: string, observedCash: string) =>
      successOf(
        compareOpeningCash({
          ...input,
          openingCash: { ...input.openingCash, cash_micros: '99796953702' },
          transactions: [],
          receipts: [],
          intents: [],
          durableFills: [],
          projectedPositions: [],
          cashReportingOffsetMicros: offset,
          cashSettlementDeltaMicros: '0',
          brokerCashSettlements: [],
          snapshot: {
            ...input.snapshot,
            cashReportingQuantumMicros: '10000',
            positions: [],
            orders: [],
            fills: [],
            account: { ...input.snapshot.account, cashMicros: observedCash, equityMicros: observedCash },
            valuation: {
              ...input.snapshot.valuation,
              cashMicros: observedCash,
              equityMicros: observedCash,
              longMarketValueMicros: '0',
            },
          },
        }),
      )
    expect(compare('0', currentCash).comparison.metrics.cashDifferenceMicros).not.toBe('0')
    expect(compare('3024', currentCash).comparison.metrics.cashDifferenceMicros).toBe('0')
    expect(compare('3024', '99796970000').comparison.metrics.cashDifferenceMicros).not.toBe('0')
    expect(compare('3024', currentCash).accountingHash).not.toBe(compare('0', currentCash).accountingHash)
  })

  test('returns exact accounting amount and canonicalization failures without throwing', () => {
    const invalidOpeningCash = failureOf(
      compareOpeningCash({
        ...comparisonInput(),
        openingCash: { cash_micros: '1000.5', observed_at: openingObservedAt },
      }),
    )
    expect(invalidOpeningCash).toEqual({
      _tag: 'AccountingAmountParseFailed',
      source: 'opening-cash',
      value: '1000.5',
    })
    expect(reconciliationAlgebraFailureDetails(invalidOpeningCash)).toEqual({
      failure: 'invariant',
      message: 'opening cash is not an integer micros value: 1000.5',
      cause: invalidOpeningCash,
    })

    const invalidCashDelta = failureOf(
      compareOpeningCash({
        ...comparisonInput(),
        transactions: [{ ...prepared.transaction, cashDeltaMicros: 'not-an-integer' }],
      }),
    )
    expect(invalidCashDelta).toEqual({
      _tag: 'AccountingAmountParseFailed',
      source: 'transaction-cash-delta',
      value: 'not-an-integer',
      transactionId: prepared.transaction.transactionId,
    })

    const invalidAccountingHash = failureOf(
      compareOpeningCash({
        ...comparisonInput(),
        accountId: '\ud800',
      }),
    )
    expect(invalidAccountingHash).toMatchObject({
      _tag: 'AccountingProjectionFailed',
      operation: 'accounting-hash',
      cause: {
        _tag: 'CanonicalJsonFailure',
        path: '$.accountId',
        reason: 'invalid-unicode-surrogate',
      },
    })
  })

  test('rejects accounting before the opening snapshot and preserves typed comparison failures', () => {
    const exact = makeComparison()
    const predates = failureOf(
      compareOpeningCash({
        accountId,
        fillExecutionTimes: new Map<string, string>(),
        openingCash: { cash_micros: '1000000000', observed_at: '2026-07-22T15:30:00.001Z' },
        transactions: [prepared.transaction],
        receipts: [receipt],
        ledgerExact: true,
        brokerFeeAccruals: [],
        cashReportingOffsetMicros: '0',
        cashSettlementDeltaMicros: '0',
        brokerCashSettlements: [],
        brokerFeeCashDeltaMicros: '0',
        snapshot: {
          cashReportingQuantumMicros: '1',
          account,
          positions: [position],
          positionsObservedAt: observedAt,
          orders: [order],
          ordersObservedAt: observedAt,
          fills: [fill],
          valuation: {
            schemaVersion: 'bayn.paper-valuation.v1',
            valuationId: hash('valuation-2'),
            accountId,
            sourceHash: hash('valuation-source-2'),
            cashMicros: account.cashMicros,
            longMarketValueMicros: position.marketValueMicros,
            shortMarketValueMicros: '0',
            equityMicros: account.equityMicros,
            asOf: observedAt,
          },
          reconciledAt,
        },
        intents: [],
        durableFills: [],
        projectedPositions: [],
      }),
    )
    expect(predates).toMatchObject({
      _tag: 'AccountingPredatesOpeningCash',
      transactionId: prepared.transaction.transactionId,
    })

    const duplicateComparison = failureOf(
      compareOpeningCash({
        accountId,
        fillExecutionTimes: new Map<string, string>(),
        openingCash: { cash_micros: '1000000000', observed_at: openingObservedAt },
        transactions: [],
        receipts: [],
        ledgerExact: true,
        brokerFeeAccruals: [],
        cashReportingOffsetMicros: '0',
        cashSettlementDeltaMicros: '0',
        brokerCashSettlements: [],
        brokerFeeCashDeltaMicros: '0',
        snapshot: {
          cashReportingQuantumMicros: '1',
          account,
          positions: [],
          positionsObservedAt: observedAt,
          orders: [order, order],
          ordersObservedAt: observedAt,
          fills: [],
          valuation: {
            schemaVersion: 'bayn.paper-valuation.v1',
            valuationId: hash('valuation-3'),
            accountId,
            sourceHash: hash('valuation-source-3'),
            cashMicros: account.cashMicros,
            longMarketValueMicros: '0',
            shortMarketValueMicros: '0',
            equityMicros: account.cashMicros,
            asOf: observedAt,
          },
          reconciledAt,
        },
        intents: [],
        durableFills: [],
        projectedPositions: [],
      }),
    )
    expect(duplicateComparison).toMatchObject({
      _tag: 'ReconciliationDecisionFailed',
      error: {
        _tag: 'DuplicateIdentity',
        collection: 'broker-client-order',
        identity: order.clientOrderId,
      },
    })
    expect(reconciliationAlgebraFailureDetails(duplicateComparison)).toMatchObject({
      failure: 'invariant',
      message: `duplicate broker-client-order identity ${order.clientOrderId}`,
      cause: {
        _tag: 'DuplicateIdentity',
        collection: 'broker-client-order',
        identity: order.clientOrderId,
      },
    })
    expect(exact.comparison.discrepancies).toEqual([])
  })

  test('ages discrepancies, builds deterministic identities, and validates readback', () => {
    const mismatch = makeComparison(AccountStatus.Restricted)
    const first = successOf(
      decideReconciliation({
        accountId,
        comparison: mismatch.comparison,
        previous: [],
        reconciledAt,
      }),
    )
    const nextObservedAt = '2026-07-22T15:30:02.000Z'
    const ongoing = successOf(
      decideReconciliation({
        accountId,
        comparison: mismatch.comparison,
        previous: first.discrepancies,
        reconciledAt: nextObservedAt,
      }),
    )
    const firstDiscrepancy = first.discrepancies[0]
    if (firstDiscrepancy === undefined) throw new Error('expected one reconciliation discrepancy')

    expect(first.status).toBe(ReconciliationStatus.Discrepancy)
    expect(first.discrepancies[0]).toMatchObject({
      firstObservedAt: reconciledAt,
      lastObservedAt: reconciledAt,
    })
    expect(ongoing.discrepancies[0]).toMatchObject({
      discrepancyId: firstDiscrepancy.discrepancyId,
      firstObservedAt: reconciledAt,
      lastObservedAt: nextObservedAt,
    })
    expect(successOf(validateReconciliationReadback(first, first.contentHash))).toBeUndefined()
    expect(failureOf(validateReconciliationReadback(first, hash('wrong-readback')))).toMatchObject({
      _tag: 'StoredReconciliationMismatch',
      reconciliationId: first.reconciliationId,
      expectedContentHash: first.contentHash,
    })
    expect(
      failureOf(
        decideReconciliation({
          accountId,
          comparison: mismatch.comparison,
          previous: [firstDiscrepancy, firstDiscrepancy],
          reconciledAt: nextObservedAt,
        }),
      ),
    ).toMatchObject({
      _tag: 'DuplicateReconciliationDiscrepancy',
      source: 'previous',
      discrepancyId: firstDiscrepancy.discrepancyId,
    })
    expect(
      failureOf(
        decideReconciliation({
          accountId,
          comparison: {
            ...mismatch.comparison,
            discrepancies: [firstDiscrepancy, firstDiscrepancy],
          },
          previous: [],
          reconciledAt: nextObservedAt,
        }),
      ),
    ).toMatchObject({
      _tag: 'DuplicateReconciliationDiscrepancy',
      source: 'current',
      discrepancyId: firstDiscrepancy.discrepancyId,
    })

    expect(
      failureOf(
        decideReconciliation({
          accountId: '\ud800',
          comparison: mismatch.comparison,
          previous: [],
          reconciledAt,
        }),
      ),
    ).toMatchObject({
      _tag: 'ReconciliationIdentityFailed',
      operation: 'reconciliation-id',
      cause: {
        _tag: 'CanonicalJsonFailure',
        path: '$.material.accountId',
        reason: 'invalid-unicode-surrogate',
      },
    })
  })

  test('validates absent and complete authority risk context without Effects', () => {
    expect(successOf(riskContextFromRow(emptyRiskRow(), 2))).toEqual({
      tradingDate: '2026-07-22',
      authority: null,
      authorityObservedAt: null,
      unknownMutationCount: 2,
      dailyTradedNotionalMicros: '0',
      dayStartEquityMicros: '1000000000',
      peakEquityMicros: '1000000000',
    })

    const updatedAt = '2026-07-22T15:30:01.000Z'
    const observedAuthorityAt = sqlTimestamp('2026-07-22T15:30:02.000Z')
    const authority = successOf(
      riskContextFromRow(
        {
          ...emptyRiskRow(),
          authority_schema_version: 'bayn.paper-authority.v1',
          authority_generation_hash: hash('authority-generation'),
          authority_maximum: Authority.Observe,
          authority_effective: Authority.Observe,
          authority_kill: KillState.Clear,
          authority_version: '1',
          authority_updated_at: updatedAt,
          authority_observed_at: observedAuthorityAt,
        },
        0,
      ),
    )
    expect(authority).toMatchObject({
      authority: {
        generationHash: hash('authority-generation'),
        maximum: Authority.Observe,
        effective: Authority.Observe,
        kill: KillState.Clear,
        version: 1,
        updatedAt,
      },
      authorityObservedAt: observedAuthorityAt.toISOString(),
    })
  })

  test('returns closed risk-row, authority-decode, and timestamp failures', () => {
    expect(
      failureOf(
        riskContextFromRow(
          {
            ...emptyRiskRow(),
            authority_reason: 'orphaned reason',
          },
          0,
        ),
      ),
    ).toMatchObject({
      _tag: 'InvalidRiskContext',
      reason: 'authority-evidence-without-state',
    })
    expect(
      failureOf(
        riskContextFromRow(
          {
            ...emptyRiskRow(),
            authority_schema_version: 'bayn.paper-authority.v1',
          },
          0,
        ),
      ),
    ).toMatchObject({
      _tag: 'InvalidRiskContext',
      reason: 'authority-state-incomplete',
      details: {
        missingFields: expect.arrayContaining(['authority_generation_hash', 'authority_observed_at']),
      },
    })

    const invalidAuthority = failureOf(
      riskContextFromRow(
        {
          ...emptyRiskRow(),
          authority_schema_version: 'bayn.paper-authority.v1',
          authority_generation_hash: hash('invalid-authority-generation'),
          authority_maximum: Authority.Observe,
          authority_effective: Authority.Execution,
          authority_kill: KillState.Clear,
          authority_version: '1',
          authority_updated_at: '2026-07-22T15:30:01.000Z',
          authority_observed_at: sqlTimestamp('2026-07-22T15:30:02.000Z'),
        },
        0,
      ),
    )
    expect(invalidAuthority).toMatchObject({
      _tag: 'AuthorityStateDecodeFailed',
      cause: expect.anything(),
    })
    if (invalidAuthority._tag !== 'AuthorityStateDecodeFailed') {
      throw new Error('expected authority-state decode failure')
    }
    const decodeDetails = reconciliationAlgebraFailureDetails(invalidAuthority)
    expect(decodeDetails.failure).toBe('decode')
    expect(decodeDetails.cause).toBe(invalidAuthority.cause)

    const invalidTimestamp = failureOf(
      riskContextFromRow(
        {
          ...emptyRiskRow(),
          authority_schema_version: 'bayn.paper-authority.v1',
          authority_generation_hash: hash('invalid-date-authority-generation'),
          authority_maximum: Authority.Observe,
          authority_effective: Authority.Observe,
          authority_kill: KillState.Clear,
          authority_version: '1',
          authority_updated_at: '2026-07-22T15:30:01.000Z',
          authority_observed_at: invalidSqlTimestamp(),
        },
        0,
      ),
    )
    expect(invalidTimestamp).toMatchObject({
      _tag: 'RiskContextTimestampFailed',
      field: 'authority_observed_at',
      epochMillis: Number.NaN,
    })
    expect(reconciliationAlgebraFailureDetails(invalidTimestamp)).toEqual({
      failure: 'invariant',
      message: 'reconciliation risk context timestamp authority_observed_at is invalid',
      cause: invalidTimestamp,
    })
  })

  test('compareOpeningCash frozen accounting cache preserves exact hashes and invalidates on any input change', () => {
    const deepFreeze = <T>(value: T): T => {
      if (typeof value === 'object' && value !== null) {
        for (const entry of Object.values(value)) deepFreeze(entry)
        Object.freeze(value)
      }
      return value
    }

    const base = comparisonInput()
    const frozenTransactions = deepFreeze(structuredClone(base.transactions))
    const frozenReceipts = deepFreeze(structuredClone(base.receipts))
    const fees = [
      { accountId, activityId: 'cache-fee-1', date: '2026-07-22', netAmountMicros: '-10000' },
      { accountId, activityId: 'cache-fee-2', date: '2026-07-22', netAmountMicros: '-20000' },
    ]
    const cashAfterFees = (BigInt(base.snapshot.account.cashMicros) - 30000n).toString()
    const snapshot = {
      ...base.snapshot,
      account: { ...base.snapshot.account, cashMicros: cashAfterFees },
      valuation: { ...base.snapshot.valuation, cashMicros: cashAfterFees },
    }
    const input = {
      ...base,
      snapshot,
      transactions: [...frozenTransactions],
      receipts: frozenReceipts,
      fees,
      brokerFeeCashDeltaMicros: '-30000',
    }

    const first = successOf(compareOpeningCash(input))
    const second = successOf(compareOpeningCash({ ...input, transactions: [...frozenTransactions] }))
    const uncachedReference = successOf(
      compareOpeningCash({
        ...input,
        transactions: structuredClone(base.transactions),
        receipts: structuredClone(base.receipts),
      }),
    )
    expect(first).toEqual(uncachedReference)
    expect(second).toEqual(uncachedReference)
    expect(second.accountingHash).toBe(uncachedReference.accountingHash)

    // Mutating an unfrozen fee in-place must recompute and never return the stale cached hash.
    fees[0]!.netAmountMicros = '-15000'
    const afterFeeMutation = successOf(compareOpeningCash(input))
    expect(afterFeeMutation.accountingHash).not.toBe(first.accountingHash)

    // Changing ledgerExact, openingCash, or adding an extra property must never hit the cache.
    const ledgerDiscrepant = successOf(compareOpeningCash({ ...input, ledgerExact: false }))
    expect(ledgerDiscrepant.accountingHash).not.toBe(afterFeeMutation.accountingHash)

    const shiftedOpening = successOf(
      compareOpeningCash({
        ...input,
        openingCash: { ...input.openingCash, cash_micros: (BigInt(input.openingCash.cash_micros) + 1n).toString() },
      }),
    )
    expect(shiftedOpening.accountingHash).not.toBe(afterFeeMutation.accountingHash)

    // Mutating an unfrozen transaction array element must never hit the frozen cache.
    const unfrozenTxs = structuredClone(base.transactions)
    const unfrozenFirst = successOf(compareOpeningCash({ ...input, transactions: unfrozenTxs }))
    Object.assign(unfrozenTxs[0]!, { feeMicros: '999' })
    const unfrozenSecond = successOf(compareOpeningCash({ ...input, transactions: unfrozenTxs }))
    expect(unfrozenSecond.accountingHash).not.toBe(unfrozenFirst.accountingHash)
  })

  test('compareOpeningCash pre-indexed position cost anchors match across multi-symbol long, short, crypto, and permuted inputs', () => {
    const multiAccount = 'multi-position-account'
    const baseMs = Date.parse('2026-10-19T14:30:00.000Z')
    const openingAt = '2026-10-19T13:30:00.000Z'
    const openingCashMicros = 500_000_000_000n
    const transactions: AccountingTransaction[] = []
    const fills: Fill[] = []
    const receipts: AccountingReceipt[] = []
    const accruals: FeeAccrual[] = []
    const fillExecutionTimes = new Map<string, string>()

    let cash = openingCashMicros
    const appendTrade = (
      symbol: string,
      side: OrderSide,
      quantityAtoms: string,
      priceAtoms: string,
      prior: { quantityAtoms: string; costMicros: string },
      step: number,
      inventorySide = AccountingInventorySide.Long,
      targetAccountId = multiAccount,
    ) => {
      const occurredAt = new Date(baseMs + step * 1000).toISOString()
      const currentFill: Fill = {
        schemaVersion: 'bayn.fill.v2',
        accountId: targetAccountId,
        fillId: `multi-fill-${fills.length}-${step}`,
        brokerOrderId: `multi-order-${symbol}-${step}`,
        clientOrderId: `multi-client-${symbol}-${step}`,
        symbol,
        side,
        quantityAtoms,
        priceAtoms,
        feeMicros: '0',
        occurredAt,
      }
      const brokerEventId = hash(`multi-event-${targetAccountId}-${symbol}-${step}`)
      const item = Result.getOrThrow(prepareAccounting(brokerEventId, currentFill, prior, 1, inventorySide))
      const itemReceipt: AccountingReceipt = {
        ...Result.getOrThrow(planAccountingReceipt(item, '1', 1)),
        recordedAt: occurredAt,
      }
      transactions.push(item.transaction)
      if (targetAccountId === multiAccount) {
        fills.push(currentFill)
        receipts.push(itemReceipt)
        cash += BigInt(item.transaction.cashDeltaMicros)
      }
      fillExecutionTimes.set(brokerEventId, `${occurredAt.slice(0, -1)}000000Z`)
      return item.transaction
    }

    // 1. Closed historical symbol noise (not in projectedPositions)
    const closedBuy = appendTrade(
      'AMD',
      OrderSide.Buy,
      '2000000000',
      '150000000000',
      { quantityAtoms: '0', costMicros: '0' },
      1,
    )
    appendTrade(
      'AMD',
      OrderSide.Sell,
      '2000000000',
      '151000000000',
      {
        quantityAtoms: closedBuy.quantityDeltaAtoms,
        costMicros: closedBuy.costBasisDeltaMicros,
      },
      2,
    )

    // 2. Equity long (NVDA) with two opening prices + partial disposal whose rounded broker average differs by 1 micro
    const nvda1 = appendTrade(
      'NVDA',
      OrderSide.Buy,
      '1000000000',
      '100000000000',
      { quantityAtoms: '0', costMicros: '0' },
      3,
    )
    const nvda2 = appendTrade(
      'NVDA',
      OrderSide.Buy,
      '2000000000',
      '100000001000',
      {
        quantityAtoms: nvda1.quantityDeltaAtoms,
        costMicros: nvda1.costBasisDeltaMicros,
      },
      4,
    )
    const nvdaQty = BigInt(nvda1.quantityDeltaAtoms) + BigInt(nvda2.quantityDeltaAtoms)
    const nvdaCost = BigInt(nvda1.costBasisDeltaMicros) + BigInt(nvda2.costBasisDeltaMicros)
    const nvdaSell = appendTrade(
      'NVDA',
      OrderSide.Sell,
      '1000000000',
      '101000000000',
      {
        quantityAtoms: nvdaQty.toString(),
        costMicros: nvdaCost.toString(),
      },
      5,
    )
    const nvdaRemQty = nvdaQty + BigInt(nvdaSell.quantityDeltaAtoms)
    const nvdaRemCost = nvdaCost + BigInt(nvdaSell.costBasisDeltaMicros)

    // 3. Equity short (AAPL) with partial cover
    const aapl1 = appendTrade(
      'AAPL',
      OrderSide.Sell,
      '3000000000',
      '200000000000',
      { quantityAtoms: '0', costMicros: '0' },
      6,
      AccountingInventorySide.Short,
    )
    const aaplCover = appendTrade(
      'AAPL',
      OrderSide.Buy,
      '1000000000',
      '199000000000',
      { quantityAtoms: aapl1.quantityDeltaAtoms, costMicros: aapl1.costBasisDeltaMicros },
      7,
      AccountingInventorySide.Short,
    )
    const aaplRemQty = BigInt(aapl1.quantityDeltaAtoms) + BigInt(aaplCover.quantityDeltaAtoms)
    const aaplRemCost = BigInt(aapl1.costBasisDeltaMicros) + BigInt(aaplCover.costBasisDeltaMicros)

    // 4. Crypto (SOL/USD and BTC/USD) with COIN accruals plus an unrelated account accrual and symbol accrual
    const buildCryptoCohort = (symbol: 'SOL/USD' | 'BTC/USD', stepBase: number) => {
      const start = transactions.length
      let q = 0n
      let c = 0n
      for (const [offset, qtyAtoms, pxAtoms] of [
        [0, '94975780000', '105490000000'],
        [1, '41550000000', '105410000000'],
        [2, '45669658070', '105400000000'],
      ] as const) {
        const tx = appendTrade(
          symbol,
          OrderSide.Buy,
          qtyAtoms,
          pxAtoms,
          { quantityAtoms: q.toString(), costMicros: c.toString() },
          stepBase + offset,
        )
        q += BigInt(tx.quantityDeltaAtoms)
        c += BigInt(tx.costBasisDeltaMicros)
      }
      const obsQty = (q - (q * 22n) / 10_000n).toString()
      const obsCost = (c - (c * 22n) / 10_000n).toString()
      const cohortAt = new Date(baseMs + (stepBase + 4) * 1000).toISOString()
      const cohort = Result.getOrThrow(
        prepareFeeAccrual(
          {
            schemaVersion: 'bayn.broker-fee-accrual.v1',
            kind: 'COIN',
            accountId: multiAccount,
            symbol,
            date: '2026-10-19',
            cycleId: hash(`cycle-${symbol}`),
            observedAt: cohortAt,
            positionSnapshotId: hash(`snap-${symbol}`),
            projectedQuantityAtoms: q.toString(),
            observedQuantityAtoms: obsQty,
            projectedCostMicros: c.toString(),
            observedCostMicros: obsCost,
            sourceTrades: transactions
              .slice(start)
              .map(({ transactionId, quantityAtoms, priceAtoms }) => ({ transactionId, quantityAtoms, priceAtoms }))
              .sort((left, right) => left.transactionId.localeCompare(right.transactionId)),
          },
          1,
        ),
      )
      accruals.push(cohort.data)
      return { symbol, qty: BigInt(obsQty), cost: BigInt(obsCost) }
    }
    const sol = buildCryptoCohort('SOL/USD', 10)
    const btc = buildCryptoCohort('BTC/USD', 20)

    // Foreign-account transaction on NVDA (must never pollute multiAccount's NVDA anchor)
    const foreignTx = appendTrade(
      'NVDA',
      OrderSide.Buy,
      '9000000000',
      '999000000000',
      { quantityAtoms: '0', costMicros: '0' },
      30,
      AccountingInventorySide.Long,
      'other-account',
    )
    const cashWithForeignDelta = cash + BigInt(foreignTx.cashDeltaMicros)

    const endAt = new Date(baseMs + 40_000).toISOString()
    const makePosition = (symbol: string, qty: bigint, cost: bigint, avgMicros: string): Position => ({
      schemaVersion: 'bayn.position.v2',
      accountId: multiAccount,
      symbol,
      quantityAtoms: qty.toString(),
      averageEntryPriceMicros: avgMicros,
      costBasisMicros: cost.toString(),
      marketPriceMicros: avgMicros,
      marketValueMicros: cost.toString(),
      unrealizedPnlMicros: '0',
      observedAt: endAt,
    })

    // NVDA rounded broker average across 1@100.000000 + 2@100.000001 = 100.000001 => 2 shares = 200.000002 (vs native 200.000001)
    const nvdaReportedCost = 200_000_002n
    const positions: Position[] = [
      makePosition('AAPL', aaplRemQty, aaplRemCost, '200000000'),
      makePosition('BTC/USD', btc.qty, btc.cost, '105450000'),
      makePosition('NVDA', nvdaRemQty, nvdaReportedCost, '100000001'),
      makePosition('SOL/USD', sol.qty, sol.cost, '105450000'),
    ]
    const longMv = btc.cost + nvdaReportedCost + sol.cost
    const shortMv = aaplRemCost
    const equity = cashWithForeignDelta + longMv + shortMv
    const projectedPositions = [
      { symbol: 'AAPL', quantityAtoms: aaplRemQty.toString(), costBasisMicros: aaplRemCost.toString() },
      { symbol: 'BTC/USD', quantityAtoms: btc.qty.toString(), costBasisMicros: btc.cost.toString() },
      { symbol: 'NVDA', quantityAtoms: nvdaRemQty.toString(), costBasisMicros: nvdaRemCost.toString() },
      { symbol: 'SOL/USD', quantityAtoms: sol.qty.toString(), costBasisMicros: sol.cost.toString() },
    ]

    const baseInput: Parameters<typeof compareOpeningCash>[0] = {
      accountId: multiAccount,
      openingCash: { cash_micros: openingCashMicros.toString(), observed_at: openingAt },
      transactions,
      fillExecutionTimes,
      fees: [],
      brokerFeeAccruals: accruals,
      brokerFeeCashDeltaMicros: '0',
      cashReportingOffsetMicros: '0',
      cashSettlementDeltaMicros: '0',
      brokerCashSettlements: [],
      receipts,
      ledgerExact: true,
      intents: [],
      durableFills: fills.map(({ fillId, brokerOrderId }) => ({ fillId, brokerOrderId, accounted: true })),
      projectedPositions,
      snapshot: {
        cashReportingQuantumMicros: '1',
        account: {
          schemaVersion: 'bayn.paper-account-snapshot.v2',
          cryptoFeeTier: null,
          accountId: multiAccount,
          status: AccountStatus.Active,
          currency: 'USD',
          cashMicros: cashWithForeignDelta.toString(),
          equityMicros: equity.toString(),
          buyingPowerMicros: cashWithForeignDelta.toString(),
          observedAt: endAt,
        },
        positions,
        positionsObservedAt: endAt,
        orders: [],
        ordersObservedAt: endAt,
        fills,
        valuation: {
          schemaVersion: 'bayn.paper-valuation.v1',
          valuationId: hash('multi-val'),
          accountId: multiAccount,
          sourceHash: hash('multi-val-src'),
          cashMicros: cashWithForeignDelta.toString(),
          longMarketValueMicros: longMv.toString(),
          shortMarketValueMicros: shortMv.toString(),
          equityMicros: equity.toString(),
          asOf: endAt,
        },
        reconciledAt: endAt,
      },
    }

    const canonical = successOf(compareOpeningCash(baseInput))
    expect(canonical.comparison.discrepancies).toEqual([])

    // Permuted transactions, accruals, and projectedPositions preserve exact position reconciliation.
    const permuted = successOf(
      compareOpeningCash({
        ...baseInput,
        transactions: transactions.toReversed(),
        brokerFeeAccruals: accruals.toReversed(),
        projectedPositions: projectedPositions.toReversed(),
      }),
    )
    expect(permuted.comparison.discrepancies).toEqual([])
    expect(permuted.comparison.metrics).toEqual(canonical.comparison.metrics)

    // Unexplained cost drift on multiple symbols produces identical discrepancies in deterministic order under permutations.
    const driftedPositions = positions.map((pos) =>
      pos.symbol === 'NVDA' || pos.symbol === 'SOL/USD'
        ? { ...pos, costBasisMicros: (BigInt(pos.costBasisMicros) + 50n).toString() }
        : pos,
    )
    const driftedCanonical = successOf(
      compareOpeningCash({
        ...baseInput,
        snapshot: { ...baseInput.snapshot, positions: driftedPositions },
      }),
    )
    const driftedPermuted = successOf(
      compareOpeningCash({
        ...baseInput,
        transactions: transactions.toReversed(),
        brokerFeeAccruals: accruals.toReversed(),
        projectedPositions: projectedPositions.toReversed(),
        snapshot: { ...baseInput.snapshot, positions: driftedPositions.toReversed() },
      }),
    )
    expect(driftedCanonical.comparison.discrepancies.map((d) => d.identity).sort()).toEqual([
      'NVDA:cost',
      'SOL/USD:cost',
    ])
    expect(driftedPermuted.comparison.discrepancies).toEqual(driftedCanonical.comparison.discrepancies)
    expect(driftedPermuted.comparison.metrics).toEqual(driftedCanonical.comparison.metrics)

    // Duplicate projectedPosition symbols still fail with DuplicateIdentity even when pre-indexed.
    const duplicateProjected = failureOf(
      compareOpeningCash({
        ...baseInput,
        projectedPositions: [projectedPositions[0]!, projectedPositions[0]!],
      }),
    )
    expect(duplicateProjected).toMatchObject({
      _tag: 'ReconciliationDecisionFailed',
      error: {
        _tag: 'DuplicateIdentity',
        collection: 'projected-position',
        identity: 'AAPL',
      },
    })

    // Missing transaction history for a projected symbol produces exact position discrepancies without throwing.
    const absentSymbol = successOf(
      compareOpeningCash({
        ...baseInput,
        projectedPositions: [
          ...projectedPositions,
          { symbol: 'MSFT', quantityAtoms: '1000000000', costBasisMicros: '400000000' },
        ],
      }),
    )
    expect(absentSymbol.comparison.discrepancies.map((d) => d.identity).sort()).toEqual(['MSFT:cost', 'MSFT:quantity'])
  })

  test('compareOpeningCash deeply-frozen fee and position cost anchor caches invalidate on ET rollover, backdated observation, and fillExecutionTimes mutation', () => {
    const deepFreeze = <T>(value: T): T => {
      if (typeof value === 'object' && value !== null) {
        for (const entry of Object.values(value)) deepFreeze(entry)
        Object.freeze(value)
      }
      return value
    }

    const base = comparisonInput()
    const frozenTransactions = deepFreeze(structuredClone(base.transactions))
    const frozenReceipts = deepFreeze(structuredClone(base.receipts))
    const frozenAccruals = deepFreeze([] as FeeAccrual[])
    const frozenProjectedPositions = deepFreeze(structuredClone(base.projectedPositions))
    const frozenFees = deepFreeze([
      { accountId, activityId: 'frozen-fee-1', date: '2026-07-22', netAmountMicros: '-10000' },
    ])
    const fillTimes = new Map(base.fillExecutionTimes)
    const cashAfterFee = (BigInt(base.snapshot.account.cashMicros) - 10000n).toString()
    const makeInput = (positionsObservedAt: string): Parameters<typeof compareOpeningCash>[0] => ({
      ...base,
      transactions: frozenTransactions,
      receipts: frozenReceipts,
      brokerFeeAccruals: frozenAccruals,
      projectedPositions: frozenProjectedPositions,
      fees: frozenFees,
      brokerFeeCashDeltaMicros: '-10000',
      fillExecutionTimes: fillTimes,
      snapshot: {
        ...base.snapshot,
        account: { ...base.snapshot.account, cashMicros: cashAfterFee },
        valuation: { ...base.snapshot.valuation, cashMicros: cashAfterFee },
        positionsObservedAt,
      },
    })

    // 1. Same ET trading day with advancing positionsObservedAt hits frozen fee + cost anchor caches.
    const sameDay1 = successOf(compareOpeningCash(makeInput('2026-07-22T15:30:05.000Z')))
    const sameDay2 = successOf(compareOpeningCash(makeInput('2026-07-22T16:00:00.000Z')))
    expect(sameDay1.comparison.discrepancies).toEqual([])
    expect(sameDay2.comparison.discrepancies).toEqual([])
    expect(sameDay2.accountingHash).toBe(sameDay1.accountingHash)

    // 2. Mutating fillExecutionTimes in-place invalidates the position cost anchor cache cleanly.
    const [eventId] = fillTimes.keys()
    const originalTime = fillTimes.get(eventId!)
    fillTimes.delete(eventId!)
    const missingTime = successOf(compareOpeningCash(makeInput('2026-07-22T16:00:00.000Z')))
    expect(missingTime.accountingHash).toBe(sameDay1.accountingHash)
    fillTimes.set(eventId!, originalTime!)

    // 3. ET trading-day rollover invalidates the intraday equity cost anchor cache.
    const nextDay = successOf(compareOpeningCash(makeInput('2026-07-23T15:30:00.000Z')))
    expect(nextDay.comparison.discrepancies).toEqual([])

    // 4. Backdated positionsObservedAt before the fill also invalidates the cache.
    const beforeFill = successOf(compareOpeningCash(makeInput('2026-07-22T15:29:00.000Z')))
    expect(beforeFill.comparison.discrepancies).toEqual([])
  })

  test('partitionBrokerOrders splits old settled orders while keeping working, unknown, held, recent, and group-linked orders inline', () => {
    const sessionReconciledAt = '2026-11-30T15:00:00.000Z' // Monday after Thanksgiving -> 5-day cutoff is 2026-11-25
    const oldAt = '2026-11-24T19:00:00.000Z' // strictly older than 2026-11-25
    const cutoffAt = '2026-11-25T14:30:00.000Z' // inclusive 5-calendar-day boundary
    const pollAt = '2026-11-30T14:59:59.000Z'

    const makeTestOrder = (brokerOrderId: string, overrides: Partial<Order> = {}): Order => ({
      schemaVersion: 'bayn.order.v3',
      accountId,
      brokerOrderId,
      clientOrderId: `client-${brokerOrderId}`,
      intentId: hash(`intent-${brokerOrderId}`),
      symbol: 'AMD',
      side: OrderSide.Buy,
      orderType: OrderType.Limit,
      limitPriceMicros: '100000000',
      timeInForce: TimeInForce.Day,
      quantityAtoms: '1000000000',
      filledQuantityAtoms: '1000000000',
      status: OrderStatus.Filled,
      observedAt: pollAt,
      ...overrides,
    })

    const makeIntentExpectation = (
      brokerOrderId: string,
      intentId: string,
      state: IntentState = IntentState.Terminal,
    ): IntentExpectation => ({
      intentId,
      clientOrderId: `client-${brokerOrderId}`,
      symbol: 'AMD',
      side: OrderSide.Buy,
      orderType: OrderType.Limit,
      submittedOrderType: OrderType.Limit,
      submittedQuantityAtoms: '1000000000',
      submittedLimitPriceMicros: '100000000',
      timeInForce: TimeInForce.Day,
      quantityAtoms: '1000000000',
      state,
      ...(state === IntentState.Terminal ? { terminalOutcome: TerminalOutcome.Filled } : {}),
      expectsBrokerOrder: true,
      brokerOrderId,
    })

    const sharedGroupIntent = hash('shared-bracket-intent')
    const oldSettled = makeTestOrder('ord-01-old-settled', { symbol: 'INTC' })
    const nonTerminal = makeTestOrder('ord-02-open', {
      symbol: 'MSFT',
      status: OrderStatus.New,
      filledQuantityAtoms: '0',
    })
    const { intentId: _omitIntent, ...unattributedBase } = makeTestOrder('ord-03-unknown', { symbol: 'META' })
    const unknownOrder: Order = unattributedBase
    const nonTerminalIntentOrder = makeTestOrder('ord-04-nonterminal-intent', { symbol: 'GOOG' })
    const heldSymbolOrder = makeTestOrder('ord-05-held-symbol', { symbol: 'NVDA' })
    const cutoffBoundaryOrder = makeTestOrder('ord-06-cutoff-boundary', { symbol: 'TSLA' })
    const recentFillOrder = makeTestOrder('ord-07-recent-fill', { symbol: 'AMZN' })
    const missingTimestampOrder = makeTestOrder('ord-08-missing-ts', { symbol: 'AAPL' })
    // Bracket/BE30 chain: parent & replaced stop are old, active stop child is open -> fixed point keeps ALL 3 inline!
    const bracketParent = makeTestOrder('ord-09-bracket-parent', {
      symbol: 'QQQ',
      intentId: sharedGroupIntent,
    })
    const bracketReplacedStop = makeTestOrder('ord-10-bracket-replaced-stop', {
      symbol: 'QQQ',
      parentBrokerOrderId: 'ord-09-bracket-parent',
      intentId: sharedGroupIntent,
      orderType: OrderType.StopLimit,
      stopPriceMicros: '95000000',
      status: OrderStatus.Replaced,
      filledQuantityAtoms: '0',
    })
    const bracketChildOpen = makeTestOrder('ord-11-bracket-child-open', {
      symbol: 'QQQ',
      parentBrokerOrderId: 'ord-09-bracket-parent',
      intentId: sharedGroupIntent,
      orderType: OrderType.StopLimit,
      stopPriceMicros: '98000000',
      status: OrderStatus.New,
      filledQuantityAtoms: '0',
    })
    const oldSettled2 = makeTestOrder('ord-12-old-settled-canceled', {
      symbol: 'IWM',
      status: OrderStatus.Canceled,
      filledQuantityAtoms: '0',
    })

    const allOrders = [
      oldSettled,
      nonTerminal,
      unknownOrder,
      nonTerminalIntentOrder,
      heldSymbolOrder,
      cutoffBoundaryOrder,
      recentFillOrder,
      missingTimestampOrder,
      bracketParent,
      bracketReplacedStop,
      bracketChildOpen,
      oldSettled2,
    ]

    const occurredAtById = new Map<string, string>([
      [oldSettled.brokerOrderId, oldAt],
      [nonTerminal.brokerOrderId, oldAt],
      [unknownOrder.brokerOrderId, oldAt],
      [nonTerminalIntentOrder.brokerOrderId, oldAt],
      [heldSymbolOrder.brokerOrderId, oldAt],
      [cutoffBoundaryOrder.brokerOrderId, cutoffAt],
      [recentFillOrder.brokerOrderId, oldAt],
      // ord-08-missing-ts intentionally absent
      [bracketParent.brokerOrderId, oldAt],
      [bracketReplacedStop.brokerOrderId, oldAt],
      [bracketChildOpen.brokerOrderId, oldAt],
      [oldSettled2.brokerOrderId, oldAt],
    ])

    const partitioned = Result.getOrThrow(
      partitionBrokerOrders({
        accountId,
        orders: allOrders,
        orderOccurredAtById: occurredAtById,
        positions: [{ ...position, symbol: 'NVDA', quantityAtoms: '1000000000' }],
        fills: [{ ...fill, brokerOrderId: recentFillOrder.brokerOrderId, occurredAt: cutoffAt }],
        intents: [
          makeIntentExpectation(oldSettled.brokerOrderId, oldSettled.intentId!, IntentState.Terminal),
          makeIntentExpectation(
            nonTerminalIntentOrder.brokerOrderId,
            nonTerminalIntentOrder.intentId!,
            IntentState.Acknowledged,
          ),
          makeIntentExpectation(oldSettled2.brokerOrderId, oldSettled2.intentId!, IntentState.Terminal),
        ],
        reconciledAt: sessionReconciledAt,
      }),
    )

    expect(partitioned.settledTailOrders.map((o) => o.brokerOrderId)).toEqual([
      'ord-01-old-settled',
      'ord-12-old-settled-canceled',
    ])
    expect(partitioned.workingOrders.map((o) => o.brokerOrderId)).toEqual([
      'ord-02-open',
      'ord-03-unknown',
      'ord-04-nonterminal-intent',
      'ord-05-held-symbol',
      'ord-06-cutoff-boundary',
      'ord-07-recent-fill',
      'ord-08-missing-ts',
      'ord-09-bracket-parent',
      'ord-10-bracket-replaced-stop',
      'ord-11-bracket-child-open',
    ])
    expect(partitioned.settledOrderTail).toMatchObject({
      orderCount: 2,
      latestObservedAt: pollAt,
    })

    // Synthetic child expectations stay ACKNOWLEDGED in accounting after the parent settles.
    const parent = makeIntentExpectation(bracketParent.brokerOrderId, sharedGroupIntent)
    const child = (order: Order) => ({
      ...makeIntentExpectation(order.brokerOrderId, sharedGroupIntent, IntentState.Acknowledged),
      parentBrokerOrderId: bracketParent.brokerOrderId,
    })
    const bracket = (state: IntentExpectation | undefined, status: OrderStatus) =>
      Result.getOrThrow(
        partitionBrokerOrders({
          accountId,
          orders: [
            bracketParent,
            bracketReplacedStop,
            { ...bracketChildOpen, status, filledQuantityAtoms: status === OrderStatus.PartiallyFilled ? '1' : '0' },
          ],
          orderOccurredAtById: occurredAtById,
          positions: [],
          fills: [],
          intents: [...(state === undefined ? [] : [state]), child(bracketReplacedStop), child(bracketChildOpen)],
          reconciledAt: sessionReconciledAt,
        }),
      )
    expect(bracket(parent, OrderStatus.Canceled).settledTailOrders).toHaveLength(3)
    expect(bracket(parent, OrderStatus.New).workingOrders).toHaveLength(3)
    expect(bracket(parent, OrderStatus.PartiallyFilled).workingOrders).toHaveLength(3)
    expect(bracket({ ...parent, unknownSince: oldAt }, OrderStatus.Canceled).workingOrders).toHaveLength(3)
    expect(bracket(undefined, OrderStatus.Canceled).workingOrders).toHaveLength(3)

    // Without orderOccurredAtById, returns v1 untouched.
    const v1 = Result.getOrThrow(
      partitionBrokerOrders({
        accountId,
        orders: allOrders,
        positions: [],
        fills: [],
        intents: [],
        reconciledAt: sessionReconciledAt,
      }),
    )
    expect(v1.settledOrderTail).toBeUndefined()
    expect(v1.workingOrders).toBe(allOrders)
  })

  test('compareOpeningCash emits v2 stateHash while still verifying 100% of historical tail orders for discrepancies', () => {
    const base = comparisonInput()
    const oldAt = '2026-07-10T15:00:00.000Z'
    const currentObservedAt = '2026-07-22T15:30:00.000Z'
    const currentReconciledAt = '2026-07-22T15:30:01.000Z'
    const flatCash = '1000000000'
    // Flat account with one prior-session (>5 days old) canceled historical order and matching terminal intent.
    const oldIntentId = hash('old-canceled-intent')
    const oldOrder: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId,
      brokerOrderId: 'old-broker-order-1',
      clientOrderId: 'old-client-order-1',
      intentId: oldIntentId,
      symbol: 'AMD',
      side: OrderSide.Buy,
      orderType: OrderType.Limit,
      limitPriceMicros: '100000000',
      timeInForce: TimeInForce.Day,
      quantityAtoms: '1000000000',
      filledQuantityAtoms: '0',
      status: OrderStatus.Canceled,
      observedAt: currentObservedAt,
    }
    const oldIntent: IntentExpectation = {
      intentId: oldIntentId,
      clientOrderId: oldOrder.clientOrderId,
      symbol: oldOrder.symbol,
      side: oldOrder.side,
      orderType: oldOrder.orderType,
      submittedOrderType: oldOrder.orderType,
      submittedQuantityAtoms: '1000000000',
      submittedLimitPriceMicros: '100000000',
      timeInForce: oldOrder.timeInForce,
      quantityAtoms: '1000000000',
      state: IntentState.Terminal,
      terminalOutcome: TerminalOutcome.Canceled,
      expectsBrokerOrder: true,
      brokerOrderId: oldOrder.brokerOrderId,
    }
    const v2Input: Parameters<typeof compareOpeningCash>[0] = {
      ...base,
      transactions: [],
      fillExecutionTimes: new Map(),
      receipts: [],
      intents: [oldIntent],
      durableFills: [],
      projectedPositions: [],
      snapshot: {
        ...base.snapshot,
        account: {
          ...base.snapshot.account,
          cashMicros: flatCash,
          equityMicros: flatCash,
          observedAt: currentObservedAt,
        },
        positions: [],
        positionsObservedAt: currentObservedAt,
        orders: [oldOrder],
        orderOccurredAtById: new Map([[oldOrder.brokerOrderId, oldAt]]),
        ordersObservedAt: currentObservedAt,
        fills: [],
        valuation: {
          ...base.snapshot.valuation,
          cashMicros: flatCash,
          longMarketValueMicros: '0',
          shortMarketValueMicros: '0',
          equityMicros: flatCash,
          asOf: currentObservedAt,
        },
        reconciledAt: currentReconciledAt,
      },
    }

    const exact = successOf(compareOpeningCash(v2Input))
    expect(exact.comparison.discrepancies).toEqual([])
    expect(exact.brokerOrders).toEqual([])
    expect(exact.settledTailOrders).toEqual([oldOrder])
    expect(exact.settledOrderTail).toMatchObject({ orderCount: 1, latestObservedAt: currentObservedAt })
    const expectedV2Hash = Result.getOrThrow(
      reconciledStateHash({
        account: v2Input.snapshot.account,
        positions: [],
        positionsObservedAt: currentObservedAt,
        orders: [],
        ordersObservedAt: currentObservedAt,
        ...(exact.settledOrderTail === undefined ? {} : { settledOrderTail: exact.settledOrderTail }),
        accountingHash: exact.accountingHash,
      }),
    )
    expect(exact.comparison.expectedHash).toBe(expectedV2Hash)
    expect(exact.comparison.observedHash).toBe(expectedV2Hash)

    // Historical discrepancy on the partitioned tail order (e.g. intent expected FILLED, broker says CANCELED) is STILL caught!
    const discrepant = successOf(
      compareOpeningCash({
        ...v2Input,
        intents: [{ ...oldIntent, terminalOutcome: TerminalOutcome.Filled }],
      }),
    )
    expect(discrepant.comparison.discrepancies.length).toBeGreaterThan(0)
    expect(discrepant.comparison.observedHash).not.toBe(discrepant.comparison.expectedHash)
  })

  test('realistic 3,500-order account shrinks serialized hot brokerState JSONB by >95%', () => {
    const sessionReconciledAt = '2026-11-30T15:00:00.000Z'
    const oldAt = '2026-11-10T15:00:00.000Z'
    const recentAt = '2026-11-30T14:45:00.000Z'
    const pollAt = '2026-11-30T14:59:59.000Z'
    const orders: Order[] = []
    const intents: IntentExpectation[] = []
    const occurredAtById = new Map<string, string>()

    for (let index = 0; index < 3_500; index++) {
      const id = `ord-${String(index).padStart(5, '0')}`
      const isRecent = index >= 3_460
      const intentId = hash(`intent-${id}`)
      const item: Order = {
        schemaVersion: 'bayn.order.v3',
        accountId,
        brokerOrderId: id,
        clientOrderId: `client-${id}`,
        intentId,
        symbol: isRecent ? 'NVDA' : 'AMD',
        side: index % 2 === 0 ? OrderSide.Buy : OrderSide.Sell,
        orderType: OrderType.Limit,
        limitPriceMicros: '125000000',
        timeInForce: TimeInForce.Day,
        quantityAtoms: '10000000000',
        filledQuantityAtoms: '10000000000',
        status: OrderStatus.Filled,
        observedAt: pollAt,
      }
      orders.push(item)
      occurredAtById.set(id, isRecent ? recentAt : oldAt)
      intents.push({
        intentId,
        clientOrderId: item.clientOrderId,
        symbol: item.symbol,
        side: item.side,
        orderType: item.orderType,
        submittedOrderType: item.orderType,
        submittedQuantityAtoms: '10000000000',
        submittedLimitPriceMicros: '125000000',
        timeInForce: item.timeInForce,
        quantityAtoms: '10000000000',
        state: IntentState.Terminal,
        terminalOutcome: TerminalOutcome.Filled,
        expectsBrokerOrder: true,
        brokerOrderId: id,
      })
    }

    const partitioned = Result.getOrThrow(
      partitionBrokerOrders({
        accountId,
        orders,
        orderOccurredAtById: occurredAtById,
        positions: [],
        fills: [],
        intents,
        reconciledAt: sessionReconciledAt,
      }),
    )
    expect(partitioned.workingOrders).toHaveLength(40)
    expect(partitioned.settledTailOrders).toHaveLength(3_460)
    expect(partitioned.settledOrderTail?.orderCount).toBe(3_460)

    const baseBrokerState = {
      account: { ...account, observedAt: pollAt },
      positions: [],
      positionsObservedAt: pollAt,
      ordersObservedAt: pollAt,
      accountingHash: hash('acct-3500'),
    }
    const v1Bytes = Buffer.byteLength(JSON.stringify({ ...baseBrokerState, orders }), 'utf8')
    const v2Bytes = Buffer.byteLength(
      JSON.stringify({
        ...baseBrokerState,
        orders: partitioned.workingOrders,
        settledOrderTail: partitioned.settledOrderTail,
      }),
      'utf8',
    )
    expect(v1Bytes).toBeGreaterThan(1_000_000)
    expect(v2Bytes).toBeLessThan(35_000)
    expect(v2Bytes / v1Bytes).toBeLessThan(0.03)
  })

  test('active in-flight submit lease defers negative mutation discrepancy, accepts positive order matches, and invalidates cache on expiry', () => {
    const leaseExpiresAt = '2026-07-24T14:30:35.000Z'
    const whileActiveAt = '2026-07-24T14:30:02.000Z'
    const atExpiryAt = leaseExpiresAt
    const body = Result.getOrThrow(orderRequestBody(requestIntent))
    const bodyHash = Result.getOrThrow(canonicalHashV1Result(body))

    const projected = successOf(
      projectIntentExpectations([
        {
          ...intentRow,
          state: IntentState.IoStarted,
          terminal_outcome: null,
          broker_order_id: null,
          mutation_operation: MutationOperation.Submit,
          mutation_event_type: MutationEventType.SubmitStarted,
          mutation_occurred_at: observedAt,
          submit_request_hash: bodyHash,
          submit_request_body: body,
          submit_lease_expires_at: leaseExpiresAt,
        },
      ]),
    )

    expect(projected.unknownMutationCount).toBe(1)
    expect(projected.intents[0]).toMatchObject({
      state: IntentState.IoStarted,
      expectsBrokerOrder: false,
      unknownSince: observedAt,
      submitLeaseExpiresAt: leaseExpiresAt,
      submittedOrderType: OrderType.Limit,
      submittedQuantityAtoms: fill.quantityAtoms,
      submittedLimitPriceMicros: fillPriceMicros,
    })
    expect(hasActiveSubmitLease(projected.intents[0]!, whileActiveAt)).toBe(true)
    expect(hasActiveSubmitLease(projected.intents[0]!, atExpiryAt)).toBe(false)

    const snapshotFor = (reconciledAt: string, orders: readonly Order[]) => ({
      accountId,
      stateHash: hash('lease-state'),
      account: { ...account, observedAt: reconciledAt },
      positions: [],
      orders,
      fills: [],
      intents: projected.intents,
      durableFills: [],
      projectedPositions: [],
      expectedCashMicros: account.cashMicros,
      valuation: {
        schemaVersion: 'bayn.paper-valuation.v1' as const,
        valuationId: hash('lease-valuation'),
        accountId,
        sourceHash: hash('lease-valuation-source'),
        cashMicros: account.cashMicros,
        longMarketValueMicros: '0',
        shortMarketValueMicros: '0',
        equityMicros: account.equityMicros,
        asOf: reconciledAt,
      },
      accountingHash: hash('lease-acct'),
      ledgerExact: true,
      reconciledAt,
    })

    // 1. Order not yet visible at broker during active lease: zero Mutation discrepancy.
    expect(Result.getOrThrow(compareOrders(snapshotFor(whileActiveAt, [])))).toEqual([])

    // 2. Order becomes positively visible at broker before TX 3: accepted immediately with zero presence discrepancy.
    const matchingOrder: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId,
      brokerOrderId: 'broker-in-flight-1',
      clientOrderId: requestIntent.clientOrderId,
      intentId: intentRow.intent_id,
      symbol: requestIntent.symbol,
      side: requestIntent.side,
      orderType: requestIntent.orderType,
      timeInForce: requestIntent.timeInForce,
      quantityAtoms: requestIntent.quantityAtoms,
      filledQuantityAtoms: '0',
      limitPriceMicros: requestIntent.limitPriceMicros,
      status: OrderStatus.New,
      observedAt: whileActiveAt,
    }
    expect(Result.getOrThrow(compareOrders(snapshotFor(whileActiveAt, [matchingOrder])))).toEqual([])

    // 3. Mismatched order still fails closed with Order presence discrepancy even while lease is active.
    const mismatchedOrder: Order = { ...matchingOrder, quantityAtoms: '9000000000' }
    const mismatched = Result.getOrThrow(compareOrders(snapshotFor(whileActiveAt, [mismatchedOrder])))
    expect(mismatched.some((d) => d.kind === DiscrepancyKind.Order && d.identity.endsWith(':presence'))).toBe(true)

    // 4. Once lease expires without TX 3 outcome, orderComparisonCache invalidates and Mutation discrepancy fires.
    const expiredNoOrder = Result.getOrThrow(compareOrders(snapshotFor(atExpiryAt, [])))
    expect(expiredNoOrder.some((d) => d.kind === DiscrepancyKind.Mutation)).toBe(true)
    const expiredWithOrder = Result.getOrThrow(compareOrders(snapshotFor(atExpiryAt, [matchingOrder])))
    expect(expiredWithOrder.some((d) => d.kind === DiscrepancyKind.Mutation)).toBe(true)
    expect(expiredWithOrder.some((d) => d.kind === DiscrepancyKind.Order && d.identity.endsWith(':presence'))).toBe(
      true,
    )
  })
})
