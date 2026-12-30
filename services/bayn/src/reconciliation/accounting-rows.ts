import { Schema } from 'effect'

import type { AccountingTransaction } from '../accounting/schema'
import { equityShortAccountingSchemaVersion } from '../accounting/schema'
import { OrderSide, type AccountingReceipt, type Fill } from '../execution/contracts'
import { legacyFillSchemaVersion } from '../execution/legacy-wire'
import { Sha256Schema as Sha256, StrictNonEmptyStringSchema as NonEmptyString } from '../schemas'
import {
  isDecimalId,
  isPositiveInt32,
  isSha256,
  isStrictNonEmptyString,
  isSymbolName,
  isUnsignedMicros,
  isUtcInstant,
  isUtcOrderTimestamp,
  isValidDateInstance,
} from './cache'

export const AccountingTransactionRowSchema = Schema.Struct({
  schema_version: Schema.Literals(['bayn.accounting-transaction.v2', equityShortAccountingSchemaVersion]),
  transaction_id: Sha256,
  broker_event_id: Sha256,
  intent_id: Schema.NullOr(Sha256),
  account_id: NonEmptyString,
  symbol: Schema.String,
  side: Schema.Enum(OrderSide),
  quantity_atoms: Schema.String,
  price_atoms: Schema.String,
  notional_micros: Schema.String,
  fee_micros: Schema.String,
  cost_basis_micros: Schema.String,
  realized_pnl_micros: Schema.String,
  quantity_delta_atoms: Schema.String,
  cost_basis_delta_micros: Schema.String,
  cash_delta_micros: Schema.String,
  ledger_plan_hash: Sha256,
  content_hash: Sha256,
  occurred_at: Schema.Date,
})

export const AccountingReceiptRowSchema = Schema.Struct({
  schema_version: Schema.Literal('bayn.paper-accounting-receipt.v1'),
  receipt_id: Sha256,
  intent_id: Schema.NullOr(Sha256),
  broker_event_id: Sha256,
  tigerbeetle_cluster_id: Schema.String,
  tigerbeetle_ledger: Schema.Int,
  account_ids: Schema.Array(Schema.String),
  transfer_ids: Schema.Array(Schema.String),
  debit_micros: Schema.String,
  credit_micros: Schema.String,
  content_hash: Sha256,
  recorded_at: Schema.Date,
})

export const accountingTransactionFromRow = (
  row: typeof AccountingTransactionRowSchema.Type,
): AccountingTransaction => ({
  schemaVersion: row.schema_version,
  transactionId: row.transaction_id,
  brokerEventId: row.broker_event_id,
  ...(row.intent_id === null ? {} : { intentId: row.intent_id }),
  accountId: row.account_id,
  symbol: row.symbol,
  side: row.side,
  quantityAtoms: row.quantity_atoms,
  priceAtoms: row.price_atoms,
  notionalMicros: row.notional_micros,
  feeMicros: row.fee_micros,
  costBasisMicros: row.cost_basis_micros,
  realizedPnlMicros: row.realized_pnl_micros,
  quantityDeltaAtoms: row.quantity_delta_atoms,
  costBasisDeltaMicros: row.cost_basis_delta_micros,
  cashDeltaMicros: row.cash_delta_micros,
  ledgerPlanHash: row.ledger_plan_hash,
  contentHash: row.content_hash,
  occurredAt: row.occurred_at.toISOString(),
})

export const accountingReceiptFromRow = (row: typeof AccountingReceiptRowSchema.Type): AccountingReceipt => ({
  schemaVersion: row.schema_version,
  receiptId: row.receipt_id,
  ...(row.intent_id === null ? {} : { intentId: row.intent_id }),
  brokerEventId: row.broker_event_id,
  tigerBeetleClusterId: row.tigerbeetle_cluster_id,
  tigerBeetleLedger: row.tigerbeetle_ledger,
  accountIds: row.account_ids,
  transferIds: row.transfer_ids,
  debitMicros: row.debit_micros,
  creditMicros: row.credit_micros,
  contentHash: row.content_hash,
  recordedAt: row.recorded_at.toISOString(),
})

export const normalizeOrderedDecimalIds = (raw: unknown, minLength: number): readonly string[] | null => {
  if (!Array.isArray(raw) || raw.length < minLength) return null
  const values: string[] = []
  let needsSort = false
  let prev = 0n
  for (let i = 0; i < raw.length; i += 1) {
    const item: unknown = raw[i]
    if (!isDecimalId(item)) return null
    values.push(item)
    const parsed = BigInt(item)
    if (i > 0) {
      if (parsed === prev) return null
      if (parsed < prev) needsSort = true
    }
    prev = parsed
  }
  if (needsSort) {
    values.sort((left, right) => {
      const a = BigInt(left)
      const b = BigInt(right)
      return a < b ? -1 : a > b ? 1 : 0
    })
    for (let i = 1; i < values.length; i += 1) {
      if (values[i] === values[i - 1]) return null
    }
  }
  return values
}

/**
 * Single-pass exact validator combining AccountingReceiptRowSchema and AccountingReceiptSchema.
 * Returns null on any malformed row so the caller falls back to full Effect Schema decoding.
 */
export const tryDecodeAccountingReceiptRow = (row: Record<string, unknown>): AccountingReceipt | null => {
  if (Object.keys(row).length !== 12) return null
  const schemaVersion = row['schema_version']
  const receiptId = row['receipt_id']
  const intentId = row['intent_id']
  const brokerEventId = row['broker_event_id']
  const clusterId = row['tigerbeetle_cluster_id']
  const ledger = row['tigerbeetle_ledger']
  const debitMicros = row['debit_micros']
  const creditMicros = row['credit_micros']
  const contentHash = row['content_hash']
  const recordedAt = row['recorded_at']

  if (
    schemaVersion !== 'bayn.paper-accounting-receipt.v1' ||
    !isSha256(receiptId) ||
    (intentId !== null && !isSha256(intentId)) ||
    !isSha256(brokerEventId) ||
    !isDecimalId(clusterId) ||
    !isPositiveInt32(ledger) ||
    !isDecimalId(debitMicros) ||
    !isDecimalId(creditMicros) ||
    debitMicros !== creditMicros ||
    !isSha256(contentHash) ||
    !isValidDateInstance(recordedAt)
  )
    return null

  const recordedAtIso = recordedAt.toISOString()
  if (!isUtcInstant(recordedAtIso)) return null

  const accountIds = normalizeOrderedDecimalIds(row['account_ids'], 2)
  if (accountIds === null) return null
  const transferIds = normalizeOrderedDecimalIds(row['transfer_ids'], 1)
  if (transferIds === null) return null

  return {
    schemaVersion,
    receiptId,
    ...(intentId === null ? {} : { intentId }),
    brokerEventId,
    tigerBeetleClusterId: clusterId,
    tigerBeetleLedger: ledger,
    accountIds,
    transferIds,
    debitMicros,
    creditMicros,
    contentHash,
    recordedAt: recordedAtIso,
  }
}

export interface DecodedAccountingHistoryFlatRow {
  readonly transaction: AccountingTransaction
  readonly fill: Fill
  readonly sourceTimestamp: string
  readonly availableAt: string
  readonly prior: { readonly quantityAtoms: string; readonly costMicros: string }
}

const isOrderSide = (value: unknown): value is OrderSide => value === OrderSide.Buy || value === OrderSide.Sell

/**
 * Single-pass exact validator for flat accounting history rows (transaction + fill + prior columns).
 * Returns null on any malformed row so the caller falls back to full Effect Schema decoding.
 */
export const tryDecodeAccountingHistoryFlatRow = (
  row: Record<string, unknown>,
): DecodedAccountingHistoryFlatRow | null => {
  if (Object.keys(row).length !== 35) return null
  const schemaVersion = row['schema_version']
  const transactionId = row['transaction_id']
  const brokerEventId = row['broker_event_id']
  const intentId = row['intent_id']
  const accountId = row['account_id']
  const symbol = row['symbol']
  const side = row['side']
  const quantityAtoms = row['quantity_atoms']
  const priceAtoms = row['price_atoms']
  const notionalMicros = row['notional_micros']
  const feeMicros = row['fee_micros']
  const costBasisMicros = row['cost_basis_micros']
  const realizedPnlMicros = row['realized_pnl_micros']
  const quantityDeltaAtoms = row['quantity_delta_atoms']
  const costBasisDeltaMicros = row['cost_basis_delta_micros']
  const cashDeltaMicros = row['cash_delta_micros']
  const ledgerPlanHash = row['ledger_plan_hash']
  const contentHash = row['content_hash']
  const occurredAt = row['occurred_at']

  const fillSchemaVersion = row['fill_schema_version']
  const fillAccountId = row['fill_account_id']
  const fillId = row['fill_id']
  const fillBrokerOrderId = row['fill_broker_order_id']
  const fillClientOrderId = row['fill_client_order_id']
  const fillIntentId = row['fill_intent_id']
  const fillSymbol = row['fill_symbol']
  const fillSide = row['fill_side']
  const fillQuantityAtoms = row['fill_quantity_atoms']
  const fillPriceAtoms = row['fill_price_atoms']
  const fillFeeMicros = row['fill_fee_micros']
  const eventOccurredAt = row['event_occurred_at']
  const sourceTimestamp = row['fill_source_timestamp']
  const availableAt = row['event_observed_at']
  const priorQuantityAtoms = row['prior_quantity_atoms']
  const priorCostMicros = row['prior_cost_micros']

  if (
    (schemaVersion !== 'bayn.accounting-transaction.v2' && schemaVersion !== equityShortAccountingSchemaVersion) ||
    !isSha256(transactionId) ||
    !isSha256(brokerEventId) ||
    (intentId !== null && !isSha256(intentId)) ||
    !isStrictNonEmptyString(accountId) ||
    typeof symbol !== 'string' ||
    !isOrderSide(side) ||
    typeof quantityAtoms !== 'string' ||
    typeof priceAtoms !== 'string' ||
    typeof notionalMicros !== 'string' ||
    typeof feeMicros !== 'string' ||
    typeof costBasisMicros !== 'string' ||
    typeof realizedPnlMicros !== 'string' ||
    typeof quantityDeltaAtoms !== 'string' ||
    typeof costBasisDeltaMicros !== 'string' ||
    typeof cashDeltaMicros !== 'string' ||
    !isSha256(ledgerPlanHash) ||
    !isSha256(contentHash) ||
    !isValidDateInstance(occurredAt) ||
    fillSchemaVersion !== legacyFillSchemaVersion ||
    !isStrictNonEmptyString(fillAccountId) ||
    !isStrictNonEmptyString(fillId) ||
    !isStrictNonEmptyString(fillBrokerOrderId) ||
    !isStrictNonEmptyString(fillClientOrderId) ||
    (fillIntentId !== null && !isSha256(fillIntentId)) ||
    !isSymbolName(fillSymbol) ||
    !isOrderSide(fillSide) ||
    !isDecimalId(fillQuantityAtoms) ||
    !isDecimalId(fillPriceAtoms) ||
    !isUnsignedMicros(fillFeeMicros) ||
    !isUtcInstant(eventOccurredAt) ||
    !isUtcOrderTimestamp(sourceTimestamp) ||
    !isUtcInstant(availableAt) ||
    typeof priorQuantityAtoms !== 'string' ||
    typeof priorCostMicros !== 'string'
  )
    return null

  const transaction: AccountingTransaction = {
    schemaVersion,
    transactionId,
    brokerEventId,
    ...(intentId === null ? {} : { intentId }),
    accountId,
    symbol,
    side,
    quantityAtoms,
    priceAtoms,
    notionalMicros,
    feeMicros,
    costBasisMicros,
    realizedPnlMicros,
    quantityDeltaAtoms,
    costBasisDeltaMicros,
    cashDeltaMicros,
    ledgerPlanHash,
    contentHash,
    occurredAt: occurredAt.toISOString(),
  }

  const fill: Fill = {
    schemaVersion: fillSchemaVersion,
    accountId: fillAccountId,
    fillId,
    brokerOrderId: fillBrokerOrderId,
    clientOrderId: fillClientOrderId,
    ...(fillIntentId === null ? {} : { intentId: fillIntentId }),
    symbol: fillSymbol,
    side: fillSide,
    quantityAtoms: fillQuantityAtoms,
    priceAtoms: fillPriceAtoms,
    feeMicros: fillFeeMicros,
    occurredAt: eventOccurredAt,
  }

  return {
    transaction,
    fill,
    sourceTimestamp,
    availableAt,
    prior: { quantityAtoms: priorQuantityAtoms, costMicros: priorCostMicros },
  }
}
