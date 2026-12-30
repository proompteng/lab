import { describe, expect, test } from 'bun:test'
import { Effect } from 'effect'

import { OrderSide, decodeAccountingReceipt } from '../execution/contracts'
import {
  normalizeOrderedDecimalIds,
  tryDecodeAccountingHistoryFlatRow,
  tryDecodeAccountingReceiptRow,
} from './accounting-rows'
import {
  createBoundedLruMap,
  fillsEqual,
  isDecimalId,
  isIsoDate,
  isPositiveInt32,
  isSha256,
  isSignedMicros,
  isStrictNonEmptyString,
  isSymbolName,
  isUnsignedMicros,
  isUtcInstant,
  isUtcOrderTimestamp,
  observedFeeMatchesStored,
} from './cache'

const validSha = 'a'.repeat(64)
const otherSha = 'b'.repeat(64)

describe('reconciliation-cache primitives and fast validators', () => {
  test('createBoundedLruMap enforces capacity and refreshes recency on get', () => {
    const cache = createBoundedLruMap<string, number>(2)
    cache.set('a', 1)
    cache.set('b', 2)
    expect(cache.size()).toBe(2)
    // Refresh 'a' so 'b' becomes oldest.
    expect(cache.get('a')).toBe(1)
    cache.set('c', 3)
    expect(cache.size()).toBe(2)
    expect(cache.get('b')).toBeUndefined()
    expect(cache.get('a')).toBe(1)
    expect(cache.get('c')).toBe(3)
    cache.delete('a')
    expect(cache.size()).toBe(1)
    cache.clear()
    expect(cache.size()).toBe(0)
  })

  test('primitive validators enforce exact boundaries', () => {
    expect(isSha256(validSha)).toBe(true)
    expect(isSha256('A'.repeat(64))).toBe(false)
    expect(isSha256('a'.repeat(63))).toBe(false)

    expect(isStrictNonEmptyString('abc')).toBe(true)
    expect(isStrictNonEmptyString(' abc')).toBe(false)
    expect(isStrictNonEmptyString('')).toBe(false)
    expect(isStrictNonEmptyString('\uD800')).toBe(false)

    expect(isIsoDate('2026-02-28')).toBe(true)
    expect(isIsoDate('2026-02-29')).toBe(false)
    expect(isIsoDate('2026-02-30')).toBe(false)

    expect(isUtcInstant('2026-12-11T15:30:00.000Z')).toBe(true)
    expect(isUtcInstant('2026-02-30T15:30:00.000Z')).toBe(false)
    expect(isUtcInstant('2026-12-11T15:30:00.000000Z')).toBe(false)

    expect(isUtcOrderTimestamp('2026-12-11T15:30:00.123456789Z')).toBe(true)
    expect(isUtcOrderTimestamp('2026-02-30T15:30:00.000000000Z')).toBe(false)
    expect(isUtcOrderTimestamp('2026-12-11T15:30:00.123Z')).toBe(false)

    expect(isDecimalId('1')).toBe(true)
    expect(isDecimalId('340282366920938463463374607431768211455')).toBe(true)
    expect(isDecimalId('340282366920938463463374607431768211456')).toBe(false)
    expect(isDecimalId('0')).toBe(false)
    expect(isDecimalId('01')).toBe(false)

    expect(isUnsignedMicros('0')).toBe(true)
    expect(isUnsignedMicros('340282366920938463463374607431768211455')).toBe(true)
    expect(isUnsignedMicros('340282366920938463463374607431768211456')).toBe(false)
    expect(isUnsignedMicros('-1')).toBe(false)

    expect(isSignedMicros('0')).toBe(true)
    expect(isSignedMicros('-170141183460469231731687303715884105728')).toBe(true)
    expect(isSignedMicros('170141183460469231731687303715884105727')).toBe(true)
    expect(isSignedMicros('170141183460469231731687303715884105728')).toBe(false)

    expect(isPositiveInt32(1)).toBe(true)
    expect(isPositiveInt32(4_294_967_295)).toBe(true)
    expect(isPositiveInt32(0)).toBe(false)
    expect(isPositiveInt32(4_294_967_296)).toBe(false)

    expect(isSymbolName('AAPL')).toBe(true)
    expect(isSymbolName('BTC/USD')).toBe(true)
    expect(isSymbolName('BTCUSD')).toBe(false)
  })

  test('tryDecodeAccountingReceiptRow sorts numeric IDs, matches AccountingReceiptSchema, and rejects malformed rows', async () => {
    const baseRow: Record<string, unknown> = {
      schema_version: 'bayn.paper-accounting-receipt.v1',
      receipt_id: validSha,
      intent_id: otherSha,
      broker_event_id: validSha,
      tigerbeetle_cluster_id: '2001',
      tigerbeetle_ledger: 7001,
      account_ids: ['100', '20'],
      transfer_ids: ['900', '30'],
      debit_micros: '50000',
      credit_micros: '50000',
      content_hash: otherSha,
      recorded_at: new Date('2026-12-11T15:30:00.000Z'),
    }
    const decoded = tryDecodeAccountingReceiptRow(baseRow)
    expect(decoded).not.toBeNull()
    expect(decoded?.accountIds).toEqual(['20', '100'])
    expect(decoded?.transferIds).toEqual(['30', '900'])
    expect(await Effect.runPromise(decodeAccountingReceipt(decoded))).toEqual(decoded!)

    // Reject duplicates, unbalanced debit/credit, excess keys, bad ledger, short arrays
    expect(normalizeOrderedDecimalIds(['10', '10'], 2)).toBeNull()
    expect(tryDecodeAccountingReceiptRow({ ...baseRow, debit_micros: '50001' })).toBeNull()
    expect(tryDecodeAccountingReceiptRow({ ...baseRow, extra: 1 })).toBeNull()
    expect(tryDecodeAccountingReceiptRow({ ...baseRow, account_ids: ['10'] })).toBeNull()
    expect(tryDecodeAccountingReceiptRow({ ...baseRow, tigerbeetle_ledger: 0 })).toBeNull()
  })

  test('tryDecodeAccountingHistoryFlatRow validates transaction + fill + prior and rejects excess keys', () => {
    const validRow: Record<string, unknown> = {
      schema_version: 'bayn.accounting-transaction.v2',
      transaction_id: validSha,
      broker_event_id: otherSha,
      intent_id: null,
      account_id: 'acct-1',
      symbol: 'AAPL',
      side: OrderSide.Buy,
      quantity_atoms: '1000000000',
      price_atoms: '100000000000',
      notional_micros: '100000000',
      fee_micros: '0',
      cost_basis_micros: '100000000',
      realized_pnl_micros: '0',
      quantity_delta_atoms: '1000000000',
      cost_basis_delta_micros: '100000000',
      cash_delta_micros: '-100000000',
      ledger_plan_hash: validSha,
      content_hash: otherSha,
      occurred_at: new Date('2026-12-11T15:30:00.000Z'),
      fill_schema_version: 'bayn.fill.v2',
      fill_account_id: 'acct-1',
      fill_id: 'fill-1',
      fill_broker_order_id: 'order-1',
      fill_client_order_id: 'client-1',
      fill_intent_id: null,
      fill_symbol: 'AAPL',
      fill_side: OrderSide.Buy,
      fill_quantity_atoms: '1000000000',
      fill_price_atoms: '100000000000',
      fill_fee_micros: '0',
      event_occurred_at: '2026-12-11T15:30:00.000Z',
      fill_source_timestamp: '2026-12-11T15:30:00.000900123Z',
      event_observed_at: '2026-12-11T15:30:00.050Z',
      prior_quantity_atoms: '0',
      prior_cost_micros: '0',
    }
    const decoded = tryDecodeAccountingHistoryFlatRow(validRow)
    expect(decoded).not.toBeNull()
    expect(decoded?.fill.fillId).toBe('fill-1')
    expect(decoded?.sourceTimestamp).toBe('2026-12-11T15:30:00.000900123Z')
    expect(decoded?.availableAt).toBe('2026-12-11T15:30:00.050Z')
    expect(tryDecodeAccountingHistoryFlatRow({ ...validRow, fill_source_timestamp: 'bad' })).toBeNull()
    expect(tryDecodeAccountingHistoryFlatRow({ ...validRow, event_observed_at: 'bad' })).toBeNull()
    expect(decoded?.transaction.intentId).toBeUndefined()
    expect(decoded?.prior).toEqual({ quantityAtoms: '0', costMicros: '0' })

    expect(tryDecodeAccountingHistoryFlatRow({ ...validRow, extra: true })).toBeNull()
    expect(tryDecodeAccountingHistoryFlatRow({ ...validRow, fill_symbol: 'BTCUSD' })).toBeNull()
    expect(tryDecodeAccountingHistoryFlatRow({ ...validRow, fill_quantity_atoms: '0' })).toBeNull()
  })

  test('observedFeeMatchesStored rejects excess keys, source timestamp drift, and invalid evidence', () => {
    const stored = {
      accountId: 'acct-1',
      activityId: 'fee-1',
      date: '2026-12-11',
      cryptoCashFee: true as const,
      netAmountMicros: '-15000',
    }
    const evidence = {
      requestId: 'req-1',
      status: 200,
      contentHash: validSha,
      observedAt: '2026-12-11T16:00:00.000Z',
    }
    const sourceCreatedAt = '2026-12-11T15:59:59.000000000Z'
    expect(
      observedFeeMatchesStored({ value: { ...stored, sourceCreatedAt }, evidence }, stored, sourceCreatedAt, 'acct-1'),
    ).toBe(true)
    expect(
      observedFeeMatchesStored(
        { value: { ...stored, sourceCreatedAt, extra: 'nope' } as unknown as typeof stored, evidence },
        stored,
        sourceCreatedAt,
        'acct-1',
      ),
    ).toBe(false)
    expect(
      observedFeeMatchesStored(
        { value: { ...stored, sourceCreatedAt: '2026-12-11T15:59:58.000000000Z' }, evidence },
        stored,
        sourceCreatedAt,
        'acct-1',
      ),
    ).toBe(false)
    expect(
      observedFeeMatchesStored(
        { value: { ...stored, netAmountMicros: '-15001' }, evidence },
        stored,
        sourceCreatedAt,
        'acct-1',
      ),
    ).toBe(false)
    expect(
      observedFeeMatchesStored(
        { value: { ...stored, sourceCreatedAt }, evidence: { ...evidence, status: 500 } },
        stored,
        sourceCreatedAt,
        'acct-1',
      ),
    ).toBe(false)
    expect(
      observedFeeMatchesStored(
        { value: { ...stored, sourceCreatedAt }, evidence: { ...evidence, observedAt: '2026-12-10T16:00:00.000Z' } },
        stored,
        sourceCreatedAt,
        'acct-1',
      ),
    ).toBe(false)
  })

  test('fillsEqual rejects any mutated field or excess property', () => {
    const fill = {
      schemaVersion: 'bayn.fill.v2' as const,
      accountId: 'acct-1',
      fillId: 'fill-1',
      brokerOrderId: 'order-1',
      clientOrderId: 'client-1',
      symbol: 'AAPL',
      side: OrderSide.Buy,
      quantityAtoms: '1000000000',
      priceAtoms: '100000000000',
      feeMicros: '0',
      occurredAt: '2026-12-11T15:30:00.000Z',
    }
    expect(fillsEqual(fill, { ...fill })).toBe(true)
    expect(fillsEqual(fill, { ...fill, priceAtoms: '100000000001' })).toBe(false)
    expect(fillsEqual(fill, { ...fill, extra: 1 } as unknown as typeof fill)).toBe(false)
  })
})
