import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import {
  decodeFillFreeCancelTradeUpdate,
  projectBrokerTradeUpdate,
  BrokerStreamReconciliationReason,
} from './trade-update-projection'
import type { BrokerNotification } from './notifications'
import { BrokerEnvironment } from './identity'
import { decodeOrder } from './alpaca/model'
import { normalizeOrderResult } from './alpaca/normalizers'
import { orderObservation, type BrokerEventInput } from './observations'
import { decideOrderVersion } from '../execution/store-decisions'
import type { IntentBinding } from '../db/intent-bindings'
import { OrderStatus, type Order } from '../execution/contracts'
import { sha256 } from '../hash'

const accountId = 'e6fe16f3-64a4-4921-8928-cadf02f92f98'
const orderId = '61e69015-8549-4bfd-b9c3-01e75843f47d'
const executionId = 'f2ef6b1a-f277-44fd-945a-cf0461cb1ea4'
const clientOrderId = 'bayn-stream-order'
const intentId = '1'.repeat(64)
const order = {
  id: orderId,
  client_order_id: clientOrderId,
  created_at: '2026-11-11T17:37:01.000000Z',
  updated_at: '2026-11-11T17:37:18.784802Z',
  submitted_at: '2026-11-11T17:37:01.000000Z',
  filled_at: '2026-11-11T17:37:18.784802Z',
  expired_at: null,
  canceled_at: null,
  failed_at: null,
  replaced_at: null,
  replaced_by: null,
  replaces: null,
  asset_id: 'b0b6dd9d-8b9b-48a9-ba46-b9d54906e415',
  symbol: 'AAPL',
  asset_class: 'us_equity',
  notional: null,
  qty: '1.25',
  filled_qty: '1.25',
  filled_avg_price: '123.45',
  order_class: '',
  order_type: 'limit',
  type: 'limit',
  side: 'buy',
  time_in_force: 'day',
  limit_price: '124',
  stop_price: null,
  status: 'filled',
  extended_hours: false,
  legs: null,
  trail_percent: null,
  trail_price: null,
  hwm: null,
}
const notification = (data: Record<string, unknown>): BrokerNotification => ({
  _tag: 'TradeUpdate',
  schemaVersion: 'bayn.broker-notification.v1',
  eventId: '2'.repeat(64),
  session: {
    identityHash: '3'.repeat(64),
    accountId,
    environment: BrokerEnvironment.Sandbox,
    credentialHash: '4'.repeat(64),
    sessionId: 'stream-session',
    sourceRevision: '5'.repeat(40),
    verifiedAt: '2026-11-11T17:37:00.000Z',
    authenticatedAt: '2026-11-11T17:37:00.001Z',
    subscribedAt: '2026-11-11T17:37:00.002Z',
  },
  receivedAt: '2026-11-11T17:37:18.790Z',
  frameJson: JSON.stringify({ stream: 'trade_updates', data }),
})
const binding = { intentId, clientOrderId }
const parentOrderId = '96fb36eb-8b7c-4341-b767-b0106c6b52cf'
const protectionBinding: IntentBinding = {
  ...binding,
  symbol: 'AAPL',
  quantityAtoms: '2000000000',
  protection: {
    _tag: 'Bracket',
    stopPriceMicros: '120000000',
    stopLimitPriceMicros: '119000000',
    profitLimitPriceMicros: '130000000',
  },
}
const childOrder = {
  ...order,
  client_order_id: 'broker-generated-child',
  status: 'held',
  filled_at: null,
  filled_qty: '0',
  filled_avg_price: null,
  qty: '2',
  side: 'sell',
  type: 'stop_limit',
  order_type: 'stop_limit',
  order_class: 'bracket',
  limit_price: '119',
  stop_price: '120',
  group_id: '693d7d82-e1e9-4d78-acd2-e720b5724c41',
  group_role: 'stop_loss',
}
const childNotification = (
  event = 'held',
  overrides: Record<string, unknown> = {},
  fields: Record<string, unknown> = {},
) =>
  notification({
    event,
    timestamp: '2026-11-11T17:37:18.784802123Z',
    order: { ...childOrder, status: event, ...overrides },
    ...fields,
  })
const canonicalChild = (source: BrokerNotification): Extract<BrokerEventInput, { readonly _tag: 'Order' }> => {
  if (source._tag !== 'TradeUpdate') throw new Error('expected trade update fixture')
  const raw = JSON.parse(source.frameJson).data.order
  const normalized = Result.getOrThrow(
    normalizeOrderResult(Result.getOrThrow(decodeOrder(raw)), accountId, source.receivedAt),
  )
  const event = Result.getOrThrow(
    orderObservation(
      { ...normalized, parentBrokerOrderId: parentOrderId },
      { status: 200, requestId: source.eventId, contentHash: sha256(source.frameJson), observedAt: source.receivedAt },
      intentId,
    ),
  )
  if (event._tag !== 'Order') throw new Error('expected canonical child order')
  return event
}
const canonicalChildOrder = (source = childNotification()): Order => {
  const event = canonicalChild(source)
  if (event._tag !== 'Order') throw new Error('expected canonical child order')
  return event.order
}

describe('broker trade-update projection', () => {
  test.each(['held', 'accepted'])('projects a valid %s lifecycle observation without inventing a fill', (event) => {
    const result = projectBrokerTradeUpdate(
      notification({
        event,
        timestamp: '2026-11-11T17:37:18.784802123Z',
        order: { ...order, status: event, filled_at: null, filled_qty: '0', filled_avg_price: null },
      }),
      [binding],
    )
    expect(result._tag).toBe('Project')
    if (result._tag !== 'Project') throw new Error('expected projected lifecycle')
    expect(result.order.order).toMatchObject({ intentId, status: 'PENDING', filledQuantityAtoms: '0' })
    expect(result.fill).toBeUndefined()
  })

  test.each(['held', 'accepted'])(
    'defers an early %s child until its exact canonical parent binding exists',
    (event) => {
      const source = childNotification(event)
      expect(projectBrokerTradeUpdate(source, [protectionBinding])).toEqual({
        _tag: 'ProtectionBindingRequired',
        eventId: source.eventId,
        observedAt: source.receivedAt,
        brokerOrderId: orderId,
        clientOrderId: childOrder.client_order_id,
        canWait: true,
      })
      const projected = projectBrokerTradeUpdate(source, [protectionBinding], canonicalChildOrder(source))
      expect(projected._tag).toBe('Project')
      if (projected._tag !== 'Project') throw new Error('expected canonical child projection')
      expect(projected.order).toEqual(canonicalChild(source))
      expect(projected.fill).toBeUndefined()
      expect(projectBrokerTradeUpdate(source, [protectionBinding], canonicalChildOrder(source))).toEqual(projected)
    },
  )

  test.each(['new', 'canceled', 'partial_fill', 'fill'])(
    'retains canonical child identity through %s updates',
    (event) => {
      const filled = event === 'partial_fill' ? '0.5' : event === 'fill' ? '2' : '0'
      const fields =
        event === 'partial_fill' || event === 'fill' ? { execution_id: executionId, price: '120', qty: filled } : {}
      const source = childNotification(
        event,
        {
          status: event === 'partial_fill' ? 'partially_filled' : event === 'fill' ? 'filled' : event,
          filled_qty: filled,
          filled_avg_price: filled === '0' ? null : '120',
          filled_at: event === 'fill' ? '2026-11-11T17:37:18.784802Z' : null,
        },
        fields,
      )
      const result = projectBrokerTradeUpdate(source, [protectionBinding], canonicalChildOrder())
      expect(result._tag).toBe('Project')
      if (result._tag !== 'Project') throw new Error('expected child lifecycle projection')
      expect(result.order).toEqual(canonicalChild(source))
      expect(result.fill === undefined).toBe(filled === '0')
      if (result.fill !== undefined) expect(result.fill.fill.intentId).toBe(intentId)
    },
  )

  test('a child precision-equivalent REST replay still requires the complete normalized parent and order content', () => {
    const source = childNotification('held', { updated_at: '2026-11-11T17:37:18.784802123Z' })
    const projection = projectBrokerTradeUpdate(source, [protectionBinding], canonicalChildOrder())
    if (projection._tag !== 'Project') throw new Error('expected protected child projection')
    const retained = {
      event_id: '6'.repeat(64),
      broker_order_id: orderId,
      content_hash: projection.order.contentHash,
      source_event_id: projection.order.sourceEventId,
      source_sequence: '7',
      broker_updated_at: projection.order.sourceTimestamp,
    }
    const replay = canonicalChild(childNotification())
    expect(Result.getOrThrow(decideOrderVersion(replay, retained))._tag).toBe('RetainEquivalentOrderVersion')
    for (const change of [
      { parentBrokerOrderId: 'foreign-parent' },
      { status: OrderStatus.Canceled },
      { filledQuantityAtoms: '1000000000' },
      { stopPriceMicros: '118000000' },
      { intentId: '9'.repeat(64) },
    ])
      expect(
        Result.getOrThrow(decideOrderVersion({ ...replay, order: { ...replay.order, ...change } }, retained))._tag,
      ).toBe('SupersedeOrderVersion')
  })

  test.each([
    ['account', { accountId: 'foreign-account' }],
    ['broker order', { brokerOrderId: parentOrderId }],
    ['client order', { clientOrderId: 'foreign-client' }],
    ['intent', { intentId: '9'.repeat(64) }],
    ['parent', { parentBrokerOrderId: orderId }],
    ['symbol', { symbol: 'MSFT' }],
    ['side', { side: 'BUY' }],
    ['type', { orderType: 'LIMIT' }],
    ['duration', { timeInForce: 'GTC' }],
  ] as const)('rejects a canonical child proof with a different %s', (_name, change) => {
    const proof = { ...canonicalChildOrder(), ...change } as Order
    expect(projectBrokerTradeUpdate(childNotification(), [protectionBinding], proof)).toMatchObject({
      _tag: 'ReconcileRequired',
      reason: BrokerStreamReconciliationReason.InvalidOrder,
    })
  })

  test.each([
    ['stop', { stop_price: '118' }],
    ['limit', { limit_price: '118' }],
    ['quantity', { qty: '3' }],
    ['side', { side: 'buy' }],
    ['role', { group_role: 'take_profit' }],
    ['class', { order_class: 'oco' }],
  ])('rejects a child whose %s differs from its immutable protection', (_name, change) => {
    expect(
      projectBrokerTradeUpdate(childNotification('held', change), [protectionBinding], canonicalChildOrder())._tag,
    ).toBe('ReconcileRequired')
  })

  test.each([
    { filled_qty: '1' },
    { status: 'filled', filled_qty: '2' },
    { filled_at: order.filled_at },
    { filled_avg_price: '120' },
    { group_id: 'malformed' },
    { group_role: 'unrecognized' },
  ])('fails closed for malformed or financial lifecycle content %j', (change) => {
    expect(
      projectBrokerTradeUpdate(childNotification('held', change), [protectionBinding], canonicalChildOrder())._tag,
    ).toBe('ReconcileRequired')
  })

  test.each([{ execution_id: executionId }, { price: '120' }, { qty: '0' }])(
    'never treats fill-bearing held events as nonfinancial waits %j',
    (fields) => {
      expect(projectBrokerTradeUpdate(childNotification('held', {}, fields), [protectionBinding])).toMatchObject({
        _tag: 'ReconcileRequired',
        reason: BrokerStreamReconciliationReason.InvalidOrder,
      })
    },
  )

  test('defers an EquityShortBracket take_profit held child whose group_id differs from the parent order', () => {
    const shortBinding: IntentBinding = {
      intentId: '8'.repeat(64),
      clientOrderId: 'bayn-short-bracket-entry',
      symbol: 'NFLX',
      quantityAtoms: '300000000000',
      protection: {
        _tag: 'EquityShortBracket',
        stopPriceMicros: '58830000',
        stopLimitPriceMicros: '58850000',
        profitLimitPriceMicros: '58340000',
      },
    }
    const source = childNotification('held', {
      symbol: 'NFLX',
      qty: '300',
      side: 'buy',
      type: 'limit',
      order_type: 'limit',
      limit_price: '58.34',
      stop_price: null,
      group_role: 'take_profit',
    })
    expect(projectBrokerTradeUpdate(source, [shortBinding])).toEqual({
      _tag: 'ProtectionBindingRequired',
      eventId: source.eventId,
      observedAt: source.receivedAt,
      brokerOrderId: orderId,
      clientOrderId: childOrder.client_order_id,
      canWait: true,
    })
    const liveNew = childNotification('new', {
      symbol: 'NFLX',
      qty: '300',
      side: 'buy',
      type: 'limit',
      order_type: 'limit',
      limit_price: '58.34',
      stop_price: null,
      group_role: 'take_profit',
    })
    expect(projectBrokerTradeUpdate(liveNew, [shortBinding])).toMatchObject({
      _tag: 'ProtectionBindingRequired',
      canWait: false,
    })
  })

  test.each([
    ['no intents', [], {}],
    ['foreign symbol', [protectionBinding], { symbol: 'MSFT' }],
    ['mismatched limit price', [protectionBinding], { limit_price: '118' }],
    ['mismatched stop price', [protectionBinding], { stop_price: '121' }],
    ['excess quantity', [protectionBinding], { qty: '3' }],
    ['wrong side', [protectionBinding], { side: 'buy' }],
  ])('fails closed as MissingIntent when a held child matches no protected intent (%s)', (_name, bindings, change) => {
    expect(projectBrokerTradeUpdate(childNotification('held', change), bindings)).toMatchObject({
      _tag: 'ReconcileRequired',
      reason: BrokerStreamReconciliationReason.MissingIntent,
    })
  })

  test('unknown or duplicate intent evidence cannot bind a protective child', () => {
    const source = childNotification()
    expect(projectBrokerTradeUpdate(source, [], canonicalChildOrder())._tag).toBe('ReconcileRequired')
    expect(projectBrokerTradeUpdate(source, [protectionBinding, protectionBinding], canonicalChildOrder())._tag).toBe(
      'ReconcileRequired',
    )
    expect(projectBrokerTradeUpdate(childNotification('held', { group_id: null }), [protectionBinding])).toMatchObject({
      _tag: 'ReconcileRequired',
      reason: BrokerStreamReconciliationReason.MissingIntent,
    })
  })

  test('normalizes a streamed fill to the same immutable order and execution identities used by reconciliation', () => {
    const result = projectBrokerTradeUpdate(
      notification({
        event: 'fill',
        timestamp: '2026-11-11T17:37:18.784802123Z',
        execution_id: executionId,
        price: '123.45',
        qty: '1.25',
        order,
      }),
      [binding],
    )
    expect(result._tag).toBe('Project')
    if (result._tag !== 'Project') throw new Error('expected projected fill')
    expect(result.order).toMatchObject({
      _tag: 'Order',
      sourceEventId: `order:${orderId}:${order.updated_at}`,
      sourceTimestamp: '2026-11-11T17:37:18.784802000Z',
      order: { accountId, brokerOrderId: orderId, clientOrderId, intentId, status: 'FILLED' },
    })
    expect(result.fill).toMatchObject({
      _tag: 'Fill',
      sourceEventId: `20261111123718784::${executionId}`,
      fill: {
        accountId,
        brokerOrderId: orderId,
        clientOrderId,
        intentId,
        quantityAtoms: '1250000000',
        priceAtoms: '123450000000',
      },
    })
  })

  test.each([
    ['missing intent binding', [], BrokerStreamReconciliationReason.MissingIntent],
    ['unknown event', [binding], BrokerStreamReconciliationReason.UnsupportedEvent],
  ])('%s fails closed into explicit reconciliation', (_name, bindings, reason) => {
    const result = projectBrokerTradeUpdate(
      notification({
        event: reason === BrokerStreamReconciliationReason.UnsupportedEvent ? 'future_event' : 'fill',
        timestamp: '2026-11-11T17:37:18.784802123Z',
        order,
      }),
      bindings,
    )
    expect(result).toMatchObject({ _tag: 'ReconcileRequired', reason })
  })

  test('recognizes the PAPER take-profit cancel report without treating its execution ID as a fill', () => {
    const canceledAt = '2026-11-11T17:37:18.784802123Z'
    const cancel = (leg: Record<string, unknown> = {}, fields: Record<string, unknown> = {}) =>
      childNotification(
        'canceled',
        {
          group_role: 'take_profit',
          type: 'limit',
          order_type: 'limit',
          limit_price: '130',
          stop_price: null,
          canceled_at: canceledAt,
          updated_at: '2026-11-11T17:37:18.786935789Z',
          ...leg,
        },
        {
          execution_id: executionId,
          event_id: '01JEEBQG3S45A1F64HHFTYWVNG',
          at: '2026-11-11T17:37:18.787009Z',
          ...fields,
        },
      )
    const decode = (source: unknown) => decodeFillFreeCancelTradeUpdate(JSON.stringify(source), accountId)
    const source = cancel()
    expect(Result.getOrThrow(decode(source))).toMatchObject({
      brokerEvent: 'canceled',
      order: { brokerOrderId: orderId, filledQuantityAtoms: '0', canceledAt },
    })
    expect(
      Result.isFailure(decode({ ...source, session: { ...source.session, environment: BrokerEnvironment.Live } })),
    ).toBe(true)
    for (const field of ['price', 'qty', 'position_qty', 'position_qtys', 'settle_date', 'legs']) {
      for (const value of ['0', null]) expect(Result.isFailure(decode(cancel({}, { [field]: value })))).toBe(true)
    }
    for (const leg of [
      { filled_qty: '0.000000001' },
      { filled_at: canceledAt },
      { filled_avg_price: '130' },
      { status: 'pending_cancel' },
      { canceled_at: null },
      { canceled_at: '2026-11-11T17:37:18.784802122Z' },
      { updated_at: '2026-11-11T17:37:18.784802122Z' },
      { updated_at: '2026-11-11T17:37:18.790000001Z' },
      { cancel_requested_at: '2026-11-11T17:37:18.784802124Z' },
      { position_intent: 'sell_to_open' },
      { trail_price: '1' },
      { trail_percent: '1' },
      { hwm: '129' },
      { failed_at: canceledAt },
      { expired_at: canceledAt },
      { replaced_at: canceledAt },
      { replaces: parentOrderId },
      { group_role: 'stop_loss' },
      { group_id: null },
      { order_class: 'oco' },
      { extended_hours: true },
      { time_in_force: 'gtc' },
      { stop_price: '120' },
      { order_type: 'stop_limit' },
      { asset_class: 'crypto' },
    ])
      expect(Result.isFailure(decode(cancel(leg)))).toBe(true)
    for (const data of [
      { event: 'pending_cancel' },
      { event: 'fill' },
      { event: 'partial_fill' },
      { execution_id: 'bad' },
      { at: 'malformed' },
      { event_id: 'malformed' },
    ])
      expect(Result.isFailure(decode(cancel({}, data)))).toBe(true)

    // SHORT equity bracket take-profit cancel with execution_id (buy / buy_to_close or omitted position_intent).
    expect(Result.getOrThrow(decode(cancel({ side: 'buy', position_intent: 'buy_to_close' })))).toMatchObject({
      brokerEvent: 'canceled',
      bracketCancel: { groupId: childOrder.group_id, canceledAt, executionId },
      order: { brokerOrderId: orderId, side: 'BUY', filledQuantityAtoms: '0', canceledAt },
    })
    expect(Result.getOrThrow(decode(cancel({ side: 'buy' })))).toMatchObject({
      brokerEvent: 'canceled',
      bracketCancel: { groupId: childOrder.group_id, canceledAt, executionId },
      order: { brokerOrderId: orderId, side: 'BUY', filledQuantityAtoms: '0', canceledAt },
    })
    // SHORT equity bracket stop_loss cancel without execution_id.
    expect(
      Result.getOrThrow(
        decodeFillFreeCancelTradeUpdate(
          JSON.stringify(
            childNotification(
              'canceled',
              {
                side: 'buy',
                position_intent: 'buy_to_close',
                group_role: 'stop_loss',
                canceled_at: canceledAt,
                updated_at: '2026-11-11T17:37:18.786935789Z',
              },
              { event_id: '01JEEBQG3S45A1F64HHFTYWVNG', at: '2026-11-11T17:37:18.787009Z' },
            ),
          ),
          accountId,
        ),
      ),
    ).toMatchObject({
      brokerEvent: 'canceled',
      order: { brokerOrderId: orderId, side: 'BUY', orderType: 'STOP_LIMIT', filledQuantityAtoms: '0', canceledAt },
    })
    // Mismatched side / position_intent pairs must still fail closed.
    for (const bad of [
      { side: 'buy', position_intent: 'sell_to_close' },
      { side: 'buy', position_intent: 'buy_to_open' },
      { side: 'sell', position_intent: 'buy_to_close' },
    ]) {
      expect(Result.isFailure(decode(cancel(bad)))).toBe(true)
    }
  })

  test('decodeFillFreeCancelTradeUpdate accepts only fill-free canceled/pending_cancel updates for the bound account', () => {
    const canceled = childNotification('canceled', {
      canceled_at: '2026-11-11T17:37:18.784802Z',
      updated_at: '2026-11-11T17:37:18.784802Z',
    })
    const decodedCanceled = Result.getOrThrow(decodeFillFreeCancelTradeUpdate(JSON.stringify(canceled), accountId))
    expect(decodedCanceled).toMatchObject({
      brokerEvent: 'canceled',
      order: {
        accountId,
        brokerOrderId: orderId,
        clientOrderId: childOrder.client_order_id,
        symbol: 'AAPL',
        side: 'SELL',
        orderType: 'STOP_LIMIT',
        timeInForce: 'DAY',
        quantityAtoms: '2000000000',
        filledQuantityAtoms: '0',
        limitPriceMicros: '119000000',
        stopPriceMicros: '120000000',
      },
    })
    expect(decodeFillFreeCancelTradeUpdate(JSON.stringify(canceled), 'other-account')).toEqual(
      Result.fail('cancel-session'),
    )

    const pendingCancel = childNotification('pending_cancel', {
      status: 'pending_cancel',
      updated_at: '2026-11-11T17:37:18.784802Z',
    })
    expect(
      Result.getOrThrow(decodeFillFreeCancelTradeUpdate(JSON.stringify(pendingCancel), accountId)).brokerEvent,
    ).toBe('pending_cancel')
    for (const pending of [
      childNotification('pending_cancel', { filled_at: '2026-11-11T17:37:18.784802Z', filled_avg_price: '120' }),
      childNotification('pending_cancel', {}, { position_qty: '0' }),
    ])
      expect(decodeFillFreeCancelTradeUpdate(JSON.stringify(pending), accountId)).toEqual(
        Result.fail('cancel-fill-fields'),
      )

    expect(
      decodeFillFreeCancelTradeUpdate(
        JSON.stringify(childNotification('canceled', {}, { execution_id: executionId })),
        accountId,
      ),
    ).toEqual(Result.fail('cancel-execution-id'))

    // Reject fills, partial fills, order_cancel_rejected, SessionReady, mismatched status, execution fields, malformed JSON.
    expect(
      decodeFillFreeCancelTradeUpdate(
        JSON.stringify(
          childNotification(
            'fill',
            { status: 'filled', filled_qty: '2' },
            { execution_id: executionId, qty: '2', price: '120' },
          ),
        ),
        accountId,
      ),
    ).toEqual(Result.fail('cancel-event'))
    expect(
      decodeFillFreeCancelTradeUpdate(
        JSON.stringify(childNotification('order_cancel_rejected', { status: 'new' })),
        accountId,
      ),
    ).toEqual(Result.fail('cancel-event'))
    expect(
      decodeFillFreeCancelTradeUpdate(JSON.stringify(childNotification('canceled', { status: 'new' })), accountId),
    ).toEqual(Result.fail('cancel-terms'))
    expect(
      decodeFillFreeCancelTradeUpdate(
        JSON.stringify(childNotification('canceled', {}, { qty: '1', price: '120' })),
        accountId,
      ),
    ).toEqual(Result.fail('cancel-fill-fields'))
    expect(
      decodeFillFreeCancelTradeUpdate(
        JSON.stringify(childNotification('canceled', { replaced_by: parentOrderId })),
        accountId,
      ),
    ).toEqual(Result.fail('cancel-terms'))
    expect(decodeFillFreeCancelTradeUpdate('{}', accountId)).toEqual(Result.fail('cancel-notification'))
    expect(decodeFillFreeCancelTradeUpdate('not-json', accountId)).toEqual(Result.fail('cancel-notification'))
  })
})
