import { describe, expect, test } from 'bun:test'

import { OrderSide, OrderStatus, OrderType, TimeInForce, type Fill, type Order } from '../execution/contracts'
import { legacyFillSchemaVersion, legacyOrderV2SchemaVersion } from '../execution/legacy-wire'
import { candidateJevProtocolV59Document, retainedJevProtocolV46Document } from './protocol'
import {
  deriveSessionStoppedSides,
  filterSessionStoppedSidesForSession,
  isSideInPostStopCooldown,
  postStopCooldownWindowForProtocol,
  symbolPostStopCooldownSides,
} from './session-stop-cooldown'

const SESSION_DATE = '2026-12-29'
const PRIOR_SESSION_DATE = '2026-12-28'
const STOP_INTENT_LONG = 'a'.repeat(64)
const STOP_INTENT_SHORT = 'b'.repeat(64)
const PROFIT_INTENT = 'c'.repeat(64)

const makeOrder = (overrides: Partial<Order> = {}): Order => {
  const orderType = overrides.orderType ?? OrderType.StopLimit
  return {
    schemaVersion: legacyOrderV2SchemaVersion,
    accountId: 'paper-1',
    brokerOrderId: 'stop-1',
    clientOrderId: 'client-1',
    symbol: 'NVDA',
    side: OrderSide.Sell,
    orderType,
    timeInForce: TimeInForce.Day,
    quantityAtoms: '10000000000',
    filledQuantityAtoms: '10000000000',
    limitPriceMicros: '139000000',
    ...(orderType === OrderType.StopLimit ? { stopPriceMicros: '139500000' } : {}),
    status: OrderStatus.Filled,
    observedAt: '2026-12-29T15:00:01.000Z',
    ...overrides,
  }
}

const makeFill = (overrides: Partial<Fill> = {}): Fill => ({
  schemaVersion: legacyFillSchemaVersion,
  accountId: 'paper-1',
  fillId: 'fill-1',
  brokerOrderId: 'stop-1',
  clientOrderId: 'client-1',
  symbol: 'NVDA',
  side: OrderSide.Sell,
  quantityAtoms: '10000000000',
  priceAtoms: '139400000000',
  feeMicros: '0',
  occurredAt: '2026-12-29T15:00:00.123000000Z',
  ...overrides,
})

describe('deriveSessionStoppedSides', () => {
  test('maps SELL STOP_LIMIT fills to LONG cooldown, BUY STOP_LIMIT fills to SHORT cooldown, and sorts canonically', () => {
    const orders = [
      makeOrder({ brokerOrderId: 'stop-nvda', symbol: 'NVDA', side: OrderSide.Sell }),
      makeOrder({ brokerOrderId: 'stop-aapl-short', symbol: 'AAPL', side: OrderSide.Buy }),
      makeOrder({ brokerOrderId: 'stop-aapl-long', symbol: 'AAPL', side: OrderSide.Sell }),
      makeOrder({ brokerOrderId: 'limit-qqq', symbol: 'QQQ', side: OrderSide.Sell, orderType: OrderType.Limit }),
    ]
    const fills = [
      makeFill({
        fillId: 'f1',
        brokerOrderId: 'stop-nvda',
        symbol: 'NVDA',
        side: OrderSide.Sell,
        occurredAt: '2026-12-29T15:00:00.000000000Z',
      }),
      makeFill({
        fillId: 'f2',
        brokerOrderId: 'stop-nvda',
        symbol: 'NVDA',
        side: OrderSide.Sell,
        occurredAt: '2026-12-29T15:05:00.000000000Z',
      }),
      makeFill({
        fillId: 'f3',
        brokerOrderId: 'stop-aapl-short',
        symbol: 'AAPL',
        side: OrderSide.Buy,
        occurredAt: '2026-12-29T14:40:00.000000000Z',
      }),
      makeFill({
        fillId: 'f4',
        brokerOrderId: 'stop-aapl-long',
        symbol: 'AAPL',
        side: OrderSide.Sell,
        occurredAt: '2026-12-29T14:35:00.000000000Z',
      }),
      makeFill({
        fillId: 'f5',
        brokerOrderId: 'limit-qqq',
        symbol: 'QQQ',
        side: OrderSide.Sell,
        occurredAt: '2026-12-29T15:10:00.000000000Z',
      }),
      makeFill({
        fillId: 'f6',
        brokerOrderId: 'stop-nvda',
        symbol: 'NVDA',
        side: OrderSide.Sell,
        quantityAtoms: '0',
        occurredAt: '2026-12-29T16:00:00.000000000Z',
      }),
      makeFill({
        fillId: 'f7',
        brokerOrderId: 'stop-nvda',
        symbol: 'NVDA',
        side: OrderSide.Sell,
        occurredAt: '2026-12-28T19:00:00.000000000Z',
      }),
    ]

    expect(deriveSessionStoppedSides({ orders, fills, sessionDate: SESSION_DATE })).toEqual([
      { symbol: 'AAPL', side: 'LONG', stoppedAt: '2026-12-29T14:35:00.000000000Z' },
      { symbol: 'AAPL', side: 'SHORT', stoppedAt: '2026-12-29T14:40:00.000000000Z' },
      { symbol: 'NVDA', side: 'LONG', stoppedAt: '2026-12-29T15:05:00.000000000Z' },
    ])
  })

  test('ignores contradictory fills whose accountId, symbol, or side disagrees with the STOP_LIMIT order', () => {
    const order = makeOrder({ brokerOrderId: 'stop-1', accountId: 'paper-1', symbol: 'NVDA', side: OrderSide.Sell })
    const fills = [
      makeFill({ fillId: 'bad-account', accountId: 'other-account' }),
      makeFill({ fillId: 'bad-symbol', symbol: 'SMH' }),
      makeFill({ fillId: 'bad-side', side: OrderSide.Buy }),
    ]

    expect(deriveSessionStoppedSides({ orders: [order], fills, sessionDate: SESSION_DATE })).toEqual([])
  })

  test('includes Bayn-initiated PROTECTIVE_STOP LIMIT exits matching protectiveStopIntentIds and excludes non-stop LIMIT exits', () => {
    const orders = [
      makeOrder({
        brokerOrderId: 'soft-stop-long',
        intentId: STOP_INTENT_LONG,
        symbol: 'NVDA',
        side: OrderSide.Sell,
        orderType: OrderType.Limit,
      }),
      makeOrder({
        brokerOrderId: 'soft-stop-short',
        intentId: STOP_INTENT_SHORT,
        symbol: 'SMH',
        side: OrderSide.Buy,
        orderType: OrderType.Limit,
      }),
      makeOrder({
        brokerOrderId: 'max-hold-exit',
        intentId: PROFIT_INTENT,
        symbol: 'QQQ',
        side: OrderSide.Sell,
        orderType: OrderType.Limit,
      }),
      makeOrder({
        brokerOrderId: 'unlinked-limit',
        symbol: 'AAPL',
        side: OrderSide.Sell,
        orderType: OrderType.Limit,
      }),
    ]
    const fills = [
      makeFill({
        fillId: 'f1',
        brokerOrderId: 'soft-stop-long',
        symbol: 'NVDA',
        side: OrderSide.Sell,
        occurredAt: '2026-12-29T16:10:00.000Z',
      }),
      makeFill({
        fillId: 'f2',
        brokerOrderId: 'soft-stop-short',
        symbol: 'SMH',
        side: OrderSide.Buy,
        occurredAt: '2026-12-29T16:12:00.000Z',
      }),
      makeFill({
        fillId: 'f3',
        brokerOrderId: 'max-hold-exit',
        symbol: 'QQQ',
        side: OrderSide.Sell,
        occurredAt: '2026-12-29T18:00:00.000Z',
      }),
      makeFill({
        fillId: 'f4',
        brokerOrderId: 'unlinked-limit',
        symbol: 'AAPL',
        side: OrderSide.Sell,
        occurredAt: '2026-12-29T18:05:00.000Z',
      }),
    ]

    expect(
      deriveSessionStoppedSides({
        orders,
        fills,
        sessionDate: SESSION_DATE,
        protectiveStopIntentIds: [STOP_INTENT_LONG, STOP_INTENT_SHORT],
      }),
    ).toEqual([
      { symbol: 'NVDA', side: 'LONG', stoppedAt: '2026-12-29T16:10:00.000Z' },
      { symbol: 'SMH', side: 'SHORT', stoppedAt: '2026-12-29T16:12:00.000Z' },
    ])
  })

  test('keeps latest stoppedAt across partial STOP_LIMIT and follow-up protective LIMIT fill, sorted canonically', () => {
    const orders = [
      makeOrder({
        brokerOrderId: 'partial-stop',
        symbol: 'NVDA',
        side: OrderSide.Sell,
        orderType: OrderType.StopLimit,
      }),
      makeOrder({
        brokerOrderId: 'release-limit',
        intentId: STOP_INTENT_LONG,
        symbol: 'NVDA',
        side: OrderSide.Sell,
        orderType: OrderType.Limit,
      }),
      makeOrder({
        brokerOrderId: 'soft-stop-short',
        intentId: STOP_INTENT_SHORT,
        symbol: 'NVDA',
        side: OrderSide.Buy,
        orderType: OrderType.Limit,
      }),
    ]
    const fills = [
      makeFill({
        fillId: 'f1',
        brokerOrderId: 'partial-stop',
        symbol: 'NVDA',
        side: OrderSide.Sell,
        occurredAt: '2026-12-29T15:35:00.000Z',
      }),
      makeFill({
        fillId: 'f2',
        brokerOrderId: 'release-limit',
        symbol: 'NVDA',
        side: OrderSide.Sell,
        occurredAt: '2026-12-29T15:36:30.000Z',
      }),
      makeFill({
        fillId: 'f3',
        brokerOrderId: 'soft-stop-short',
        symbol: 'NVDA',
        side: OrderSide.Buy,
        occurredAt: '2026-12-29T17:00:00.000Z',
      }),
    ]

    expect(
      deriveSessionStoppedSides({
        orders,
        fills,
        sessionDate: SESSION_DATE,
        protectiveStopIntentIds: [STOP_INTENT_LONG, STOP_INTENT_SHORT],
      }),
    ).toEqual([
      { symbol: 'NVDA', side: 'LONG', stoppedAt: '2026-12-29T15:36:30.000Z' },
      { symbol: 'NVDA', side: 'SHORT', stoppedAt: '2026-12-29T17:00:00.000Z' },
    ])
  })

  test('excludes prior-session fills and non-positive fill quantities for protective LIMIT intents', () => {
    const orders = [
      makeOrder({
        brokerOrderId: 'prev-day-stop',
        intentId: STOP_INTENT_LONG,
        symbol: 'NVDA',
        side: OrderSide.Sell,
        orderType: OrderType.Limit,
      }),
      makeOrder({
        brokerOrderId: 'zero-fill-stop',
        intentId: STOP_INTENT_SHORT,
        symbol: 'SMH',
        side: OrderSide.Buy,
        orderType: OrderType.Limit,
      }),
    ]
    const fills = [
      makeFill({
        fillId: 'f-prev',
        brokerOrderId: 'prev-day-stop',
        symbol: 'NVDA',
        side: OrderSide.Sell,
        occurredAt: '2026-12-28T20:59:00.000Z',
      }),
      makeFill({
        fillId: 'f-zero',
        brokerOrderId: 'zero-fill-stop',
        symbol: 'SMH',
        side: OrderSide.Buy,
        quantityAtoms: '0',
        occurredAt: '2026-12-29T16:00:00.000Z',
      }),
    ]

    expect(
      deriveSessionStoppedSides({
        orders,
        fills,
        sessionDate: SESSION_DATE,
        protectiveStopIntentIds: [STOP_INTENT_LONG, STOP_INTENT_SHORT],
      }),
    ).toEqual([])
  })
})

describe('filterSessionStoppedSidesForSession', () => {
  test('drops stale prior-session and next-session entries while keeping same-session and legacy entries', () => {
    const entries = [
      { symbol: 'AAPL', side: 'LONG' as const, stoppedAt: '2026-12-28T20:00:00.000Z' },
      { symbol: 'NVDA', side: 'LONG' as const, stoppedAt: '2026-12-29T15:00:00.000Z' },
      { symbol: 'QQQ', side: 'SHORT' as const },
      { symbol: 'SMH', side: 'SHORT' as const, stoppedAt: '2026-12-30T14:35:00.000Z' },
    ]

    expect(filterSessionStoppedSidesForSession(entries, SESSION_DATE)).toEqual([
      { symbol: 'NVDA', side: 'LONG', stoppedAt: '2026-12-29T15:00:00.000Z' },
      { symbol: 'QQQ', side: 'SHORT' },
    ])
    expect(filterSessionStoppedSidesForSession(undefined, SESSION_DATE)).toEqual([])
  })

  test('uses America/New_York trading date across UTC midnight boundary', () => {
    const entries = [
      // 2026-12-29T04:59:59Z is 2026-12-28 23:59:59 EST (prior trading day).
      { symbol: 'AAPL', side: 'LONG' as const, stoppedAt: '2026-12-29T04:59:59.000Z' },
      // 2026-12-29T05:00:00Z is 2026-12-29 00:00:00 EST (current trading day).
      { symbol: 'NVDA', side: 'LONG' as const, stoppedAt: '2026-12-29T05:00:00.000Z' },
    ]

    expect(filterSessionStoppedSidesForSession(entries, PRIOR_SESSION_DATE)).toEqual([entries[0]!])
    expect(filterSessionStoppedSidesForSession(entries, SESSION_DATE)).toEqual([entries[1]!])
  })
})

describe('postStopCooldownWindowForProtocol and isSideInPostStopCooldown', () => {
  test('on v59, blocks same-session and legacy stops, ignores stale prior-session stops, and preserves opposite side', () => {
    const window = postStopCooldownWindowForProtocol(candidateJevProtocolV59Document, '2026-12-29T15:00:00.000Z')
    expect(window.sessionDate).toBe(SESSION_DATE)
    expect(window.cooldownMs).toBeUndefined()

    const stoppedSides = [
      { symbol: 'AAPL', side: 'LONG' as const, stoppedAt: '2026-12-28T19:59:00.000Z' },
      { symbol: 'NVDA', side: 'LONG' as const, stoppedAt: '2026-12-29T14:45:00.000Z' },
      { symbol: 'QQQ', side: 'SHORT' as const },
    ]

    expect(isSideInPostStopCooldown(stoppedSides, 'AAPL', 'LONG', window)).toBe(false)
    expect(isSideInPostStopCooldown(stoppedSides, 'NVDA', 'LONG', window)).toBe(true)
    expect(isSideInPostStopCooldown(stoppedSides, 'NVDA', 'SHORT', window)).toBe(false)
    expect(isSideInPostStopCooldown(stoppedSides, 'QQQ', 'SHORT', window)).toBe(true)
    expect(symbolPostStopCooldownSides(stoppedSides, 'AAPL', window)).toEqual([])
    expect(symbolPostStopCooldownSides(stoppedSides, 'NVDA', window)).toEqual(['LONG'])
    expect(symbolPostStopCooldownSides(stoppedSides, 'QQQ', window)).toEqual(['SHORT'])
  })

  test('on timed cooldown protocol, enforces cooldownMs strictly and ignores stale prior-session stops', () => {
    const stoppedAt = '2026-12-29T14:30:00.000Z'
    const staleAt = '2026-12-28T19:59:00.000Z'
    const stoppedSides = [
      { symbol: 'AAPL', side: 'LONG' as const, stoppedAt: staleAt },
      { symbol: 'NVDA', side: 'LONG' as const, stoppedAt },
    ]

    const inside = postStopCooldownWindowForProtocol(retainedJevProtocolV46Document, '2026-12-29T14:35:00.000Z')
    expect(inside.sessionDate).toBe(SESSION_DATE)
    expect(typeof inside.cooldownMs).toBe('number')
    expect(isSideInPostStopCooldown(stoppedSides, 'AAPL', 'LONG', inside)).toBe(false)
    expect(isSideInPostStopCooldown(stoppedSides, 'NVDA', 'LONG', inside)).toBe(true)

    const afterExpiry = postStopCooldownWindowForProtocol(
      retainedJevProtocolV46Document,
      new Date(Date.parse(stoppedAt) + inside.cooldownMs!).toISOString(),
    )
    expect(isSideInPostStopCooldown(stoppedSides, 'NVDA', 'LONG', afterExpiry)).toBe(false)
  })
})
