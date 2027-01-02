import { expect, test } from 'bun:test'
import { Result } from 'effect'
import fc from 'fast-check'

import {
  alpacaLimitPriceIncrementMicros,
  quantizeAlpacaLimitPriceMicros,
  quantizeInstrumentPriceMicros,
  type AlpacaLimitPriceDirection,
} from '../alpaca-price'
import {
  AccountStatus as ContractAccountStatus,
  OrderSide as ContractOrderSide,
  OrderStatus as ContractOrderStatus,
  OrderType as ContractOrderType,
  TimeInForce as ContractTimeInForce,
  accountSnapshotSchemaVersion,
  type Order as ContractOrder,
} from '../../execution/contracts'
import { legacyOrderV2SchemaVersion } from '../../execution/legacy-wire'
import { canonicalHashV1Result, canonicalJsonV1Result } from '../../hash'
import type { IsoDate } from '../../schemas'
import {
  brokerStateV1SchemaVersion,
  brokerStateV2SchemaVersion,
  reconciledStateHash,
  registerFrozenOrderCanonicalJson,
  settledOrderTailHash,
  type ReconciledStateMaterial,
  type SettledOrderTail,
} from '../../reconciliation/broker-model'
import { checkProperty } from '../../testing/property-test-support'
import {
  AccountStatus,
  AssetClass,
  OrderClass,
  OrderSide,
  OrderStatus,
  OrderType,
  TimeInForce,
  TradeActivitySide,
  TradeActivityType,
} from './model'
import {
  decimalToMicrosResult,
  normalizeAccountResult,
  normalizeFillActivityResult,
  normalizeMarketCalendarResult,
  normalizeOrderResult,
} from './normalizers'

const equitySymbolArb = fc.constantFrom('AAPL', 'AMD', 'MSFT', 'NVDA', 'QQQ', 'SPY')
const cryptoSymbolArb = fc.constantFrom('BTC/USD', 'ETH/USD', 'SOL/USD')
const directionArb = fc.constantFrom<AlpacaLimitPriceDirection>('DOWN', 'UP')

const priceMicrosArb = fc.oneof(
  fc.bigInt({ min: 1n, max: 999_999n }),
  fc.bigInt({ min: 999_900n, max: 1_010_000n }),
  fc.bigInt({ min: 1_000_000n, max: 500_000_000_000n }),
)

const formatSignedNanosDecimal = (nanos: bigint): string => {
  const negative = nanos < 0n
  const magnitude = negative ? -nanos : nanos
  const whole = magnitude / 1_000_000_000n
  const frac = (magnitude % 1_000_000_000n).toString().padStart(9, '0').replace(/0+$/, '')
  const body = frac.length === 0 ? whole.toString() : `${whole.toString()}.${frac}`
  return negative && magnitude > 0n ? `-${body}` : body
}

const formatUnsignedMicrosDecimal = (micros: bigint): string => {
  const whole = micros / 1_000_000n
  const frac = (micros % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '')
  return frac.length === 0 ? whole.toString() : `${whole.toString()}.${frac}`
}

const weekdays2026: readonly IsoDate[] = (() => {
  const dates: IsoDate[] = []
  const start = Date.UTC(2026, 0, 2)
  const end = Date.UTC(2026, 11, 31)
  for (let ms = start; ms <= end; ms += 86_400_000) {
    const day = new Date(ms).getUTCDay()
    if (day >= 1 && day <= 5) {
      dates.push(new Date(ms).toISOString().slice(0, 10) as IsoDate)
    }
  }
  return dates
})()

const sampleAccountId = '11111111-1111-4111-8111-111111111111'
const sampleAssetId = '22222222-2222-4222-8222-222222222222'
const sampleOrderId = '33333333-3333-4333-8333-333333333333'
const sampleObservedAt = '2026-12-21T15:30:00.000Z'

test('property: Alpaca equity and crypto price quantization is idempotent, monotonic, and exact-increment aligned', () => {
  checkProperty(
    'alpaca-price-quantization',
    fc.property(
      priceMicrosArb,
      priceMicrosArb,
      directionArb,
      equitySymbolArb,
      cryptoSymbolArb,
      (p1, p2, direction, equitySymbol, cryptoSymbol) => {
        const low = p1 <= p2 ? p1 : p2
        const high = p1 <= p2 ? p2 : p1

        const down = quantizeAlpacaLimitPriceMicros(p1, 'DOWN')
        const up = quantizeAlpacaLimitPriceMicros(p1, 'UP')
        const increment = alpacaLimitPriceIncrementMicros(p1)

        expect(down).toBeGreaterThanOrEqual(0n)
        expect(down).toBeLessThanOrEqual(p1)
        expect(up).toBeGreaterThanOrEqual(p1)
        expect(p1 - down).toBeLessThan(increment)
        expect(up - p1).toBeLessThan(increment)

        // Exact increment divisibility at the output tier.
        expect(down % alpacaLimitPriceIncrementMicros(down)).toBe(0n)
        expect(up % alpacaLimitPriceIncrementMicros(up)).toBe(0n)

        // Idempotency across repeated quantization.
        expect(quantizeAlpacaLimitPriceMicros(down, 'DOWN')).toBe(down)
        expect(quantizeAlpacaLimitPriceMicros(up, 'UP')).toBe(up)

        // Monotonicity.
        expect(quantizeAlpacaLimitPriceMicros(low, direction)).toBeLessThanOrEqual(
          quantizeAlpacaLimitPriceMicros(high, direction),
        )

        // Equity delegates to Alpaca tick rules; crypto preserves exact micros.
        expect(quantizeInstrumentPriceMicros(equitySymbol, p1, direction)).toBe(
          quantizeAlpacaLimitPriceMicros(p1, direction),
        )
        expect(quantizeInstrumentPriceMicros(cryptoSymbol, p1, direction)).toBe(p1)
      },
    ),
    200,
  )
})

test('property: decimalToMicrosResult and Alpaca account equity rounding bound daily-loss guards conservatively', () => {
  checkProperty(
    'alpaca-account-equity-rounding-bounds',
    fc.property(
      fc.bigInt({ min: -50_000_000_000_000n, max: 50_000_000_000_000n }),
      fc.bigInt({ min: -50_000_000_000_000n, max: 50_000_000_000_000n }),
      fc.bigInt({ min: 0n, max: 50_000_000_000n }),
      fc.bigInt({ min: 1n, max: 999n }),
      (equityNanos, lastEquityNanos, cashMicros, subMicroTail) => {
        const cashDecimal = formatUnsignedMicrosDecimal(cashMicros)
        const cashDecoded = decimalToMicrosResult(cashDecimal, false, 'cash')
        expect(Result.isSuccess(cashDecoded)).toBe(true)
        if (Result.isSuccess(cashDecoded)) {
          expect(cashDecoded.success).toBe(cashMicros.toString())
        }

        // Exact mode must fail closed whenever a non-zero sub-micro digit is present.
        const exactSubMicro = `${cashMicros / 1_000_000n}.000000${subMicroTail.toString().padStart(3, '0')}`
        const subMicroRes = decimalToMicrosResult(exactSubMicro, true, 'sub-micro')
        expect(Result.isFailure(subMicroRes)).toBe(true)
        if (Result.isFailure(subMicroRes)) {
          expect(subMicroRes.failure.reason).toBe('DECIMAL_PRECISION')
        }

        const rawAccount = {
          id: sampleAccountId,
          account_number: 'PA3BAYNTEST',
          status: AccountStatus.Active,
          currency: 'USD' as const,
          cash: cashDecimal,
          equity: formatSignedNanosDecimal(equityNanos),
          last_equity: formatSignedNanosDecimal(lastEquityNanos),
          buying_power: cashDecimal,
          account_blocked: false,
          trading_blocked: false,
          trade_suspended_by_user: false,
        }

        const normalized = normalizeAccountResult(rawAccount, sampleAccountId, sampleObservedAt)
        expect(Result.isSuccess(normalized)).toBe(true)
        if (Result.isSuccess(normalized)) {
          const eqMicros = BigInt(normalized.success.equityMicros)
          const lastEqMicros = BigInt(normalized.success.lastEquityMicros)

          // Current equity rounds DOWN (<= exact); previous equity rounds UP (>= exact).
          expect(eqMicros * 1000n).toBeLessThanOrEqual(equityNanos)
          expect(equityNanos - eqMicros * 1000n).toBeLessThan(1000n)
          expect(lastEqMicros * 1000n).toBeGreaterThanOrEqual(lastEquityNanos)
          expect(lastEqMicros * 1000n - lastEquityNanos).toBeLessThan(1000n)

          // Daily PnL in micros can never overstate actual PnL (never understates drawdown).
          expect((eqMicros - lastEqMicros) * 1000n).toBeLessThanOrEqual(equityNanos - lastEquityNanos)
        }

        // Account binding mismatch must fail closed.
        const wrongAccount = normalizeAccountResult(
          rawAccount,
          '99999999-9999-4999-8999-999999999999',
          sampleObservedAt,
        )
        expect(Result.isFailure(wrongAccount)).toBe(true)
        if (Result.isFailure(wrongAccount)) {
          expect(wrongAccount.failure.reason).toBe('ACCOUNT_BINDING')
        }
      },
    ),
    150,
  )
})

test('property: decimalToMicrosResult rejects malformed decimal strings fail-closed', () => {
  const malformedDecimalArb = fc.oneof(
    fc.constantFrom('', ' ', '+1', '01', '-0', '-0.0', '-0.000000', '1.', '.5', '1e5', 'NaN', 'Infinity', '--1'),
    fc.string({ minLength: 1, maxLength: 16 }).filter((s) => !/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(s)),
  )

  checkProperty(
    'alpaca-malformed-decimal-fail-closed',
    fc.property(malformedDecimalArb, (value) => {
      const res = decimalToMicrosResult(value, false, 'fuzzed')
      expect(Result.isFailure(res)).toBe(true)
    }),
    150,
  )
})

test('property: normalizeMarketCalendarResult is permutation-invariant over session order and fails closed on duplicates, out-of-range, or inverted hours', () => {
  const sessionSliceArb = fc.integer({ min: 0, max: weekdays2026.length - 12 }).chain((startIdx) =>
    fc.uniqueArray(fc.integer({ min: startIdx, max: startIdx + 11 }), { minLength: 1, maxLength: 8 }).chain((indices) =>
      fc.tuple(
        fc.constant(indices.map((i) => weekdays2026[i]!)),
        fc.array(fc.constantFrom<'13:00' | '16:00'>('13:00', '16:00'), {
          minLength: indices.length,
          maxLength: indices.length,
        }),
        fc.shuffledSubarray(
          indices.map((_, idx) => idx),
          { minLength: indices.length, maxLength: indices.length },
        ),
      ),
    ),
  )

  checkProperty(
    'alpaca-market-calendar-permutation-invariance',
    fc.property(sessionSliceArb, ([dates, closes, perm]) => {
      const sortedDates = [...dates].sort()
      const query = { start: sortedDates[0]!, end: sortedDates.at(-1)! }
      const raw = dates.map((date, idx) => ({
        date,
        open: '09:30',
        close: closes[idx]!,
        session_open: '0400',
        session_close: '2000',
      }))
      const permuted = perm.map((idx) => raw[idx]!)

      const resA = normalizeMarketCalendarResult(raw, query)
      const resB = normalizeMarketCalendarResult(permuted, query)

      expect(Result.isSuccess(resA)).toBe(true)
      expect(Result.isSuccess(resB)).toBe(true)
      if (Result.isSuccess(resA) && Result.isSuccess(resB)) {
        expect(resA.success.normalizedResponseHash).toBe(resB.success.normalizedResponseHash)
        expect(resA.success.sessions).toEqual(resB.success.sessions)
        for (let i = 1; i < resA.success.sessions.length; i++) {
          expect(resA.success.sessions[i - 1]!.date < resA.success.sessions[i]!.date).toBe(true)
        }
      }

      // Duplicate session date must fail closed with CALENDAR_DUPLICATE.
      const dupRes = normalizeMarketCalendarResult([...raw, raw[0]!], query)
      expect(Result.isFailure(dupRes)).toBe(true)
      if (Result.isFailure(dupRes)) {
        expect(dupRes.failure.reason).toBe('CALENDAR_DUPLICATE')
      }

      // Out-of-range session date must fail closed with CALENDAR_RANGE.
      const outOfRangeRes = normalizeMarketCalendarResult(
        [
          ...raw,
          { date: '2025-12-31' as IsoDate, open: '09:30', close: '16:00', session_open: '0400', session_close: '2000' },
        ],
        query,
      )
      expect(Result.isFailure(outOfRangeRes)).toBe(true)
      if (Result.isFailure(outOfRangeRes)) {
        expect(outOfRangeRes.failure.reason).toBe('CALENDAR_RANGE')
      }

      // Inverted open >= close must fail closed with CALENDAR_HOURS.
      const invertedRes = normalizeMarketCalendarResult(
        [{ date: sortedDates[0]!, open: '16:00', close: '09:30', session_open: '0400', session_close: '2000' }],
        query,
      )
      expect(Result.isFailure(invertedRes)).toBe(true)
      if (Result.isFailure(invertedRes)) {
        expect(invertedRes.failure.reason).toBe('CALENDAR_HOURS')
      }
    }),
    100,
  )
})

test('property: normalizeOrderResult and normalizeFillActivityResult enforce wire shape and quantity conservation invariants', () => {
  checkProperty(
    'alpaca-order-and-fill-wire-invariants',
    fc.property(
      equitySymbolArb,
      fc.integer({ min: 1, max: 10_000 }),
      fc.integer({ min: 0, max: 10_000 }),
      fc.integer({ min: 100, max: 100_000 }),
      fc.constantFrom(OrderSide.Buy, OrderSide.Sell),
      fc.constantFrom(OrderType.Market, OrderType.Limit, OrderType.StopLimit),
      (symbol, qty, filledOffset, priceCents, side, orderType) => {
        const priceStr = (priceCents / 100).toFixed(2)
        const baseOrder = {
          id: sampleOrderId,
          client_order_id: 'bayn-prop-order',
          created_at: sampleObservedAt,
          filled_at: null,
          expired_at: null,
          canceled_at: null,
          failed_at: null,
          replaced_at: null,
          replaced_by: null,
          replaces: null,
          asset_id: sampleAssetId,
          symbol,
          asset_class: AssetClass.UsEquity,
          notional: null,
          qty: String(qty),
          filled_qty: String(Math.min(qty, filledOffset)),
          filled_avg_price: filledOffset > 0 ? priceStr : null,
          order_class: OrderClass.Simple,
          type: orderType,
          side,
          time_in_force: TimeInForce.Day,
          limit_price: orderType === OrderType.Limit || orderType === OrderType.StopLimit ? priceStr : null,
          stop_price: orderType === OrderType.StopLimit ? priceStr : null,
          status: OrderStatus.New,
          extended_hours: false,
          legs: null,
          trail_percent: null,
          trail_price: null,
          hwm: null,
        }

        const validOrder = normalizeOrderResult(baseOrder, sampleAccountId, sampleObservedAt)
        expect(Result.isSuccess(validOrder)).toBe(true)

        // Both qty and notional present, or both null -> ORDER_SHAPE failure.
        expect(
          Result.isFailure(normalizeOrderResult({ ...baseOrder, notional: '1000' }, sampleAccountId, sampleObservedAt)),
        ).toBe(true)
        expect(
          Result.isFailure(normalizeOrderResult({ ...baseOrder, qty: null }, sampleAccountId, sampleObservedAt)),
        ).toBe(true)

        // filled_qty > qty -> ORDER_SHAPE failure.
        expect(
          Result.isFailure(
            normalizeOrderResult({ ...baseOrder, filled_qty: String(qty + 1) }, sampleAccountId, sampleObservedAt),
          ),
        ).toBe(true)

        // Multi-leg order class -> ORDER_SHAPE failure.
        expect(
          Result.isFailure(
            normalizeOrderResult({ ...baseOrder, order_class: OrderClass.MultiLeg }, sampleAccountId, sampleObservedAt),
          ),
        ).toBe(true)

        // Limit or StopLimit missing required price -> ORDER_SHAPE failure.
        if (orderType === OrderType.Limit || orderType === OrderType.StopLimit) {
          expect(
            Result.isFailure(
              normalizeOrderResult({ ...baseOrder, limit_price: null }, sampleAccountId, sampleObservedAt),
            ),
          ).toBe(true)
        }

        // Fill activity conservation: cum_qty >= qty, Fill => leaves === 0, PartialFill => leaves > 0.
        const fillBase = {
          activity_type: 'FILL' as const,
          id: `20261221::${sampleOrderId}`,
          account_id: sampleAccountId,
          cum_qty: String(qty),
          leaves_qty: '0',
          price: priceStr,
          qty: String(Math.max(1, Math.min(qty, filledOffset || 1))),
          side: side === OrderSide.Buy ? TradeActivitySide.Buy : TradeActivitySide.SellShort,
          symbol,
          transaction_time: sampleObservedAt,
          order_id: sampleOrderId,
          type: TradeActivityType.Fill,
        }
        const okFill = normalizeFillActivityResult(fillBase, sampleAccountId)
        expect(Result.isSuccess(okFill)).toBe(true)
        if (Result.isSuccess(okFill)) {
          // Short-sell activities normalize cleanly to OrderSide.Sell.
          expect(okFill.success.side).toBe(side)
        }

        // Fill with non-zero leaves must fail.
        expect(Result.isFailure(normalizeFillActivityResult({ ...fillBase, leaves_qty: '1' }, sampleAccountId))).toBe(
          true,
        )
        // PartialFill with zero leaves must fail.
        expect(
          Result.isFailure(
            normalizeFillActivityResult({ ...fillBase, type: TradeActivityType.PartialFill }, sampleAccountId),
          ),
        ).toBe(true)
        // cum_qty < qty must fail.
        expect(
          Result.isFailure(normalizeFillActivityResult({ ...fillBase, cum_qty: '1', qty: '2' }, sampleAccountId)),
        ).toBe(true)
      },
    ),
    150,
  )
})

test('property: fastBrokerStateHash matches full canonical reconciledStateHash with registered frozen orders', () => {
  const orderArb = fc
    .record({
      idx: fc.integer({ min: 1, max: 100_000 }),
      symbol: equitySymbolArb,
      side: fc.constantFrom(ContractOrderSide.Buy, ContractOrderSide.Sell),
      qty: fc.integer({ min: 1, max: 500 }),
      limitMicros: fc.integer({ min: 1_000_000, max: 500_000_000 }),
    })
    .map(
      ({ idx, symbol, side, qty, limitMicros }): ContractOrder => ({
        schemaVersion: legacyOrderV2SchemaVersion,
        accountId: sampleAccountId,
        brokerOrderId: `broker-${idx}`,
        clientOrderId: `client-${idx}`,
        symbol,
        side,
        orderType: ContractOrderType.Limit,
        timeInForce: ContractTimeInForce.Day,
        quantityAtoms: (BigInt(qty) * 1_000_000_000n).toString(),
        filledQuantityAtoms: '0',
        limitPriceMicros: String(limitMicros),
        status: ContractOrderStatus.New,
        observedAt: sampleObservedAt,
      }),
    )

  checkProperty(
    'reconciled-state-fast-vs-canonical-hash',
    fc.property(
      fc.array(orderArb, { minLength: 0, maxLength: 16 }),
      fc.option(
        fc.record({
          tailHash: fc.constant('b'.repeat(64)),
          orderCount: fc.integer({ min: 1, max: 10_000 }),
          latestObservedAt: fc.constantFrom('2026-07-22T14:29:59.000Z', sampleObservedAt),
        }),
        { nil: undefined },
      ),
      (orders, settledOrderTail: SettledOrderTail | undefined) => {
        const account = {
          schemaVersion: accountSnapshotSchemaVersion,
          accountId: sampleAccountId,
          status: ContractAccountStatus.Active,
          currency: 'USD' as const,
          cashMicros: '100000000000',
          equityMicros: '100000000000',
          buyingPowerMicros: '200000000000',
          cryptoFeeTier: null,
          observedAt: sampleObservedAt,
        }

        const unfrozenMaterial: ReconciledStateMaterial = {
          account,
          positions: [],
          positionsObservedAt: sampleObservedAt,
          orders: orders.map((order) => ({ ...order })),
          ordersObservedAt: sampleObservedAt,
          ...(settledOrderTail === undefined ? {} : { settledOrderTail }),
          accountingHash: 'a'.repeat(64),
        }

        const frozenOrders = Object.freeze(
          orders.map((order) => {
            const frozen = Object.freeze({ ...order })
            const encoded = canonicalJsonV1Result(frozen)
            expect(Result.isSuccess(encoded)).toBe(true)
            if (Result.isSuccess(encoded)) {
              registerFrozenOrderCanonicalJson(frozen, encoded.success)
            }
            return frozen
          }),
        )

        const frozenMaterial: ReconciledStateMaterial = {
          ...unfrozenMaterial,
          orders: frozenOrders,
        }

        const slowHash = reconciledStateHash(unfrozenMaterial)
        const fastHash = reconciledStateHash(frozenMaterial)
        const directBrokerHash = canonicalHashV1Result(
          settledOrderTail === undefined
            ? {
                schemaVersion: brokerStateV1SchemaVersion,
                account,
                positions: [],
                positionsObservedAt: sampleObservedAt,
                orders: unfrozenMaterial.orders,
                ordersObservedAt: sampleObservedAt,
              }
            : {
                schemaVersion: brokerStateV2SchemaVersion,
                account,
                positions: [],
                positionsObservedAt: sampleObservedAt,
                orders: unfrozenMaterial.orders,
                ordersObservedAt: sampleObservedAt,
                settledOrderTail,
              },
        )
        const directStateHash = Result.flatMap(directBrokerHash, (brokerStateHash) =>
          canonicalHashV1Result({
            schemaVersion: 'bayn.paper-risk-reconciled-state.v1',
            brokerStateHash,
            accountingHash: unfrozenMaterial.accountingHash,
          }),
        )
        expect(Result.isSuccess(slowHash)).toBe(true)
        expect(Result.isSuccess(fastHash)).toBe(true)
        expect(Result.isSuccess(directStateHash)).toBe(true)
        if (Result.isSuccess(slowHash) && Result.isSuccess(fastHash) && Result.isSuccess(directStateHash)) {
          expect(fastHash.success).toBe(slowHash.success)
          expect(fastHash.success).toBe(directStateHash.success)
        }
      },
    ),
    100,
  )

  checkProperty(
    'settled-order-tail-hash-observedAt-invariance',
    fc.property(
      fc.array(orderArb, { minLength: 1, maxLength: 12 }),
      fc.integer({ min: 1, max: 59 }),
      (orders, second) => {
        const nextObservedAt = `2026-07-22T14:31:${String(second).padStart(2, '0')}.000Z`
        const repolled = orders.map((order) => ({ ...order, observedAt: nextObservedAt }))
        const firstHash = settledOrderTailHash(sampleAccountId, orders)
        const secondHash = settledOrderTailHash(sampleAccountId, repolled)
        expect(Result.isSuccess(firstHash)).toBe(true)
        expect(Result.isSuccess(secondHash)).toBe(true)
        if (Result.isSuccess(firstHash) && Result.isSuccess(secondHash)) {
          expect(secondHash.success).toBe(firstHash.success)
        }
      },
    ),
    80,
  )
})
