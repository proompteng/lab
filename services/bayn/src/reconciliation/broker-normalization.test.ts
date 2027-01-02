import { expect, test } from 'bun:test'
import { Result } from 'effect'

import { OrderClass, OrderStatus, OrderSide } from '../broker/alpaca/model'
import { observedBrokerSnapshotFixture } from '../broker/alpaca/observed-snapshot.fixture'
import type { IntentBinding } from '../db/intent-bindings'
import { canonicalHashV1Result } from '../hash'
import {
  brokerStateV2SchemaVersion,
  reconciledStateHash,
  settledOrderTailHash,
  settledOrderTailSchemaVersion,
  stripOrderObservedAt,
} from './broker-model'
import { normalizeSnapshot } from './broker-normalization'
import { normalizationFixture } from './broker-normalization.test-support'

test('normalizes protection history identically to explicit child bindings, preserving event order and identity', () => {
  const { snapshot, bindings } = normalizationFixture(100)
  const expandedBindings: IntentBinding[] = [...bindings]
  const rows = snapshot.history.orders.rows.flatMap((observed) => {
    const { legs, ...parent } = observed.value
    const binding = bindings.find((item) => item.clientOrderId === parent.clientOrderId)
    if (binding === undefined) throw new Error('missing fixture binding')
    for (const child of legs ?? []) {
      expandedBindings.push({ intentId: binding.intentId, clientOrderId: child.clientOrderId })
    }
    return [{ ...observed, value: parent }, ...(legs ?? []).map((value) => ({ ...observed, value }))]
  })
  const explicit = {
    ...snapshot,
    history: { ...snapshot.history, orders: { ...snapshot.history.orders, rows } },
  }
  const actual = Result.getOrThrow(normalizeSnapshot(snapshot, bindings))
  const { protectionGroups, ...events } = actual
  const { protectionGroups: explicitGroups, ...explicitEvents } = Result.getOrThrow(
    normalizeSnapshot(explicit, expandedBindings),
  )
  expect(events).toEqual(explicitEvents)
  expect(protectionGroups).toHaveLength(100)
  expect(explicitGroups).toEqual([])
  expect(actual.orderEvents.map((event) => event.order.brokerOrderId)).toEqual(
    rows.map((row) => row.value.brokerOrderId),
  )
  expect(Result.getOrThrow(normalizeSnapshot(snapshot, [...bindings].reverse()))).toEqual(actual)
  expect(Result.getOrThrow(normalizeSnapshot(snapshot, bindings))).toEqual(actual)
})

test('keeps the first duplicate binding for protection verification and retains failure precedence', () => {
  const { snapshot, bindings } = normalizationFixture(1)
  const binding = bindings[0]
  if (binding === undefined) throw new Error('missing fixture binding')
  const withoutProtection: IntentBinding = { clientOrderId: binding.clientOrderId, intentId: binding.intentId }
  const missingFirst = normalizeSnapshot(snapshot, [withoutProtection, binding])
  expect(Result.isFailure(missingFirst) && missingFirst.failure.failure).toEqual({
    _tag: 'Validation',
    reason: 'UnexpectedOrderEvent',
    detail: 'broker children have no immutable strategy protection intent',
  })
  const validFirst = normalizeSnapshot(snapshot, [binding, withoutProtection])
  expect(Result.isFailure(validFirst) && validFirst.failure.failure).toEqual({
    _tag: 'Validation',
    reason: 'DuplicateIntentClientOrderId',
    detail: `duplicate intent client order ID ${binding.clientOrderId}`,
  })
})

test('preserves missing protection failures before duplicate validation and does not reuse expanded child bindings', () => {
  const { snapshot, bindings } = normalizationFixture(2)
  const binding = bindings[0]
  if (binding === undefined) throw new Error('missing fixture binding')
  const missing = normalizeSnapshot(snapshot, [binding, binding])
  expect(Result.isFailure(missing) && missing.failure.failure).toEqual({
    _tag: 'Validation',
    reason: 'UnexpectedOrderEvent',
    detail: 'broker children have no immutable strategy protection intent',
  })
  const first = snapshot.history.orders.rows[0]
  const child = first?.value.legs?.[0]
  if (first === undefined || child === undefined) throw new Error('missing fixture child')
  const repeatedChild = {
    ...snapshot,
    history: {
      ...snapshot.history,
      orders: { ...snapshot.history.orders, rows: [first, { ...first, value: { ...child, legs: [] } }] },
    },
  }
  const result = normalizeSnapshot(repeatedChild, bindings)
  expect(Result.isFailure(result) && result.failure.failure).toEqual({
    _tag: 'Validation',
    reason: 'UnexpectedOrderEvent',
    detail: 'broker children have no immutable strategy protection intent',
  })
})

test('coalesces only a verified identical nested/standalone child regardless of row order or read metadata', () => {
  const { snapshot, bindings } = normalizationFixture(1)
  const parent = snapshot.history.orders.rows[0]!
  const { parentBrokerOrderId: _parent, ...child } = parent.value.legs![0]!
  const standalone = { ...parent, value: { ...child, observedAt: '2026-10-25T00:00:01.000Z' } }
  const expected = Result.getOrThrow(normalizeSnapshot(snapshot, bindings))
  for (const rows of [
    [parent, standalone],
    [standalone, parent],
  ]) {
    const input = { ...snapshot, history: { ...snapshot.history, orders: { ...snapshot.history.orders, rows } } }
    expect(Result.getOrThrow(normalizeSnapshot(input, bindings))).toEqual(expected)
  }
})

test('rejects conflicting identity, economic terms, lifecycle state and ownership in an overlapping child', () => {
  const { snapshot, bindings } = normalizationFixture(1)
  const parent = snapshot.history.orders.rows[0]!
  const child = parent.value.legs![0]!
  const changes = [
    { accountId: 'other-account' },
    { status: OrderStatus.New },
    { side: OrderSide.Buy },
    { clientOrderId: 'other-client' },
    { brokerOrderId: 'other-broker' },
    { quantityAtoms: '1' },
    { filledQuantityAtoms: '1' },
    { limitPriceMicros: '1' },
    { symbol: 'QQQ' },
    { assetId: 'other-asset' },
    { parentBrokerOrderId: 'other-parent' },
    { updatedAt: '2026-10-25T00:00:01.000Z' },
    { replaces: 'other-order' },
    { filledAveragePriceMicros: '1' },
    { extendedHours: true },
  ]
  for (const change of changes) {
    const rows = [parent, { ...parent, value: { ...child, ...change } }]
    const input = { ...snapshot, history: { ...snapshot.history, orders: { ...snapshot.history.orders, rows } } }
    expect(Result.isFailure(normalizeSnapshot(input, bindings))).toBe(true)
  }
})

test('retains duplicate standalone rejection, including repeated otherwise valid aliases', () => {
  const { snapshot, bindings } = normalizationFixture(1)
  const parent = snapshot.history.orders.rows[0]!
  const child = { ...parent, value: parent.value.legs![0]! }
  for (const rows of [
    [parent, child, child],
    [parent, parent],
  ]) {
    const input = { ...snapshot, history: { ...snapshot.history, orders: { ...snapshot.history.orders, rows } } }
    expect(Result.isFailure(normalizeSnapshot(input, bindings))).toBe(true)
  }
})

test('overlap preserves distinct child orders, immutable attribution, fill identities and fee amounts', () => {
  const { snapshot, bindings } = normalizationFixture(1)
  const parent = snapshot.history.orders.rows[0]!
  const fixture = observedBrokerSnapshotFixture(
    snapshot.account.value.id,
    parent.value.observedAt,
    parent.value.createdAt,
  )
  const fill = fixture.snapshot.history.fills[0]!
  const input = {
    ...snapshot,
    history: {
      ...snapshot.history,
      fills: [{ ...fill, value: { ...fill.value, brokerOrderId: parent.value.brokerOrderId } }],
      fees: [
        {
          evidence: parent.evidence,
          value: {
            accountId: snapshot.account.value.id,
            activityId: 'fee-1',
            date: '2026-10-25',
            netAmountMicros: '-100',
          },
        },
      ],
    },
  }
  const expected = Result.getOrThrow(normalizeSnapshot(input, bindings))
  const rows = [parent, ...parent.value.legs!.map((value) => ({ ...parent, value }))]
  const overlapping = { ...input, history: { ...input.history, orders: { ...input.history.orders, rows } } }
  expect(Result.getOrThrow(normalizeSnapshot(overlapping, bindings))).toEqual(expected)
  expect(expected.orderEvents).toHaveLength(3)
  expect(expected.fillEvents).toHaveLength(1)
  expect(expected.fees).toEqual(input.history.fees)
})

test('coalesces an identical OCO stop child without losing the parent take-profit order', () => {
  const { snapshot, bindings } = normalizationFixture(1)
  const original = snapshot.history.orders.rows[0]!
  const binding = bindings[0]!
  const parent = {
    ...original,
    value: {
      ...original.value,
      orderClass: OrderClass.OneCancelsOther,
      status: OrderStatus.Canceled,
      side: OrderSide.Sell,
      filledQuantityAtoms: '0',
      limitPriceMicros: '210000000',
      legs: [original.value.legs![0]!],
    },
  }
  const ocoBindings: IntentBinding[] = [
    {
      ...binding,
      protection: {
        _tag: 'Oco',
        entryDecisionHash: 'a'.repeat(64),
        stopPriceMicros: '190000000',
        stopLimitPriceMicros: '189000000',
        profitLimitPriceMicros: '210000000',
      },
    },
  ]
  const history = { ...snapshot.history, orders: { ...snapshot.history.orders, rows: [parent] } }
  const expected = Result.getOrThrow(normalizeSnapshot({ ...snapshot, history }, ocoBindings))
  const rows = [parent, { ...parent, value: parent.value.legs[0]! }]
  expect(
    Result.getOrThrow(
      normalizeSnapshot({ ...snapshot, history: { ...history, orders: { ...history.orders, rows } } }, ocoBindings),
    ),
  ).toEqual(expected)
  expect(expected.orderEvents).toHaveLength(2)
})

test('rejects a broker child claimed by two separately valid protection groups', () => {
  const { snapshot, bindings } = normalizationFixture(2)
  const first = snapshot.history.orders.rows[0]!
  const second = snapshot.history.orders.rows[1]!
  const sharedId = first.value.legs![0]!.brokerOrderId
  const rows = [
    first,
    {
      ...second,
      value: {
        ...second.value,
        legs: second.value.legs!.map((child, index) => (index === 0 ? { ...child, brokerOrderId: sharedId } : child)),
      },
    },
  ]
  const result = normalizeSnapshot(
    { ...snapshot, history: { ...snapshot.history, orders: { ...snapshot.history.orders, rows } } },
    bindings,
  )
  expect(Result.isFailure(result) && result.failure.failure).toEqual({
    _tag: 'Validation',
    reason: 'UnexpectedOrderEvent',
    detail: 'broker child belongs to multiple protection groups',
  })
})

test('reuses validated order and fill observations across refreshed poll timestamps while invalidating any semantic or timestamp defect', () => {
  const { snapshot, bindings } = normalizationFixture(1)
  const parent = snapshot.history.orders.rows[0]!
  const fixture = observedBrokerSnapshotFixture(
    snapshot.account.value.id,
    parent.value.observedAt,
    parent.value.createdAt,
  )
  const fill = fixture.snapshot.history.fills[0]!
  const base = {
    ...snapshot,
    history: {
      ...snapshot.history,
      fills: [{ ...fill, value: { ...fill.value, brokerOrderId: parent.value.brokerOrderId } }],
    },
  }
  const first = Result.getOrThrow(normalizeSnapshot(base, bindings))
  // Mutating returned objects must never corrupt cached observations.
  ;(first.orderEvents[0] as { contentHash: string }).contentHash = 'corrupted'
  ;(first.fillEvents[0]!.fill as { priceAtoms: string }).priceAtoms = 'corrupted'

  const refreshedAt = '2026-10-25T00:05:00.000Z'
  const refreshed = {
    ...base,
    account: {
      ...base.account,
      evidence: { ...base.account.evidence, observedAt: refreshedAt },
      value: { ...base.account.value, observedAt: refreshedAt },
    },
    positions: {
      ...base.positions,
      evidence: { ...base.positions.evidence, observedAt: refreshedAt },
      value: base.positions.value.map((position) => ({ ...position, observedAt: refreshedAt })),
    },
    history: {
      ...base.history,
      orders: {
        observedAt: refreshedAt,
        rows: base.history.orders.rows.map((row) => ({
          evidence: { ...row.evidence, observedAt: refreshedAt },
          value: {
            ...row.value,
            observedAt: refreshedAt,
            ...(row.value.legs === undefined
              ? {}
              : { legs: row.value.legs.map((leg) => ({ ...leg, observedAt: refreshedAt })) }),
          },
        })),
      },
      fills: base.history.fills.map((row) => ({
        evidence: { ...row.evidence, observedAt: refreshedAt },
        value: { ...row.value, observedAt: refreshedAt },
      })),
    },
  }
  const second = Result.getOrThrow(normalizeSnapshot(refreshed, bindings))
  expect(second.orderEvents[0]!.observedAt).toBe(refreshedAt)
  expect(second.orderEvents[0]!.order.observedAt).toBe(refreshedAt)
  expect(second.orderEvents[0]!.contentHash).not.toBe('corrupted')
  expect(second.fillEvents[0]!.observedAt).toBe(refreshedAt)
  expect(second.fillEvents[0]!.fill.priceAtoms).toBe(fill.value.priceAtoms)

  // Updating a fill field or order binding must recompute instead of serving stale cached output.
  const repricedFill = {
    ...refreshed,
    history: {
      ...refreshed.history,
      fills: refreshed.history.fills.map((row) => ({
        ...row,
        value: { ...row.value, priceAtoms: '123456789000000' },
      })),
    },
  }
  const repriced = Result.getOrThrow(normalizeSnapshot(repricedFill, bindings))
  expect(repriced.fillEvents[0]!.fill.priceAtoms).toBe('123456789000000')
  expect(repriced.fillEvents[0]!.contentHash).not.toBe(second.fillEvents[0]!.contentHash)

  // Invalid refreshed observedAt and mismatched evidence timestamps must still fail closed.
  const badObservedAt = {
    ...refreshed,
    history: {
      ...refreshed.history,
      orders: {
        ...refreshed.history.orders,
        rows: refreshed.history.orders.rows.map((row) => ({
          ...row,
          evidence: { ...row.evidence, observedAt: 'not-a-timestamp' },
          value: { ...row.value, observedAt: 'not-a-timestamp' },
        })),
      },
    },
  }
  expect(Result.isFailure(normalizeSnapshot(badObservedAt, bindings))).toBe(true)

  const mismatchedEvidence = {
    ...refreshed,
    history: {
      ...refreshed.history,
      orders: {
        ...refreshed.history.orders,
        rows: refreshed.history.orders.rows.map((row) => ({
          ...row,
          evidence: { ...row.evidence, observedAt: '2026-10-25T00:05:01.000Z' },
        })),
      },
    },
  }
  const mismatchResult = normalizeSnapshot(mismatchedEvidence, bindings)
  expect(Result.isFailure(mismatchResult) && mismatchResult.failure.failure).toMatchObject({
    _tag: 'Normalization',
    stage: 'order',
    error: { _tag: 'ObservationTimeMismatch' },
  })
})

test('reconciledStateHash on frozen normalized orders matches uncached canonicalHash bit-for-bit', () => {
  const { snapshot, bindings } = normalizationFixture(25)
  const normalized = Result.getOrThrow(normalizeSnapshot(snapshot, bindings))
  const state = {
    account: normalized.account.account,
    positions: normalized.positions.positions.map((event) => event.position),
    positionsObservedAt: normalized.positions.observedAt,
    orders: normalized.orderEvents.map((event) => event.order),
    ordersObservedAt: snapshot.history.orders.observedAt,
    accountingHash: 'a'.repeat(64),
  }
  const clonedState = structuredClone(state)
  const fastHash = Result.getOrThrow(reconciledStateHash(state))
  const uncachedHash = Result.getOrThrow(reconciledStateHash(clonedState))
  const expectedBrokerStateHash = Result.getOrThrow(
    canonicalHashV1Result({
      schemaVersion: 'bayn.paper-risk-broker-state.v1',
      account: clonedState.account,
      positions: clonedState.positions,
      positionsObservedAt: clonedState.positionsObservedAt,
      orders: clonedState.orders,
      ordersObservedAt: clonedState.ordersObservedAt,
    }),
  )
  const expectedStateHash = Result.getOrThrow(
    canonicalHashV1Result({
      schemaVersion: 'bayn.paper-risk-reconciled-state.v1',
      brokerStateHash: expectedBrokerStateHash,
      accountingHash: clonedState.accountingHash,
    }),
  )
  expect(fastHash).toBe(uncachedHash)
  expect(fastHash).toBe(expectedStateHash)
  expect(Object.isFrozen(state.orders[0])).toBe(true)
})

test('reconciledStateHash v2 with settledOrderTail matches uncached canonicalHash bit-for-bit for frozen and empty orders', () => {
  const { snapshot, bindings } = normalizationFixture(10)
  const normalized = Result.getOrThrow(normalizeSnapshot(snapshot, bindings))
  const allOrders = normalized.orderEvents.map((event) => event.order)
  const workingOrders = allOrders.slice(0, 3)
  const tailOrders = allOrders.slice(3)
  const tailHash = Result.getOrThrow(settledOrderTailHash(normalized.account.accountId, tailOrders))
  const expectedTailHash = Result.getOrThrow(
    canonicalHashV1Result({
      schemaVersion: settledOrderTailSchemaVersion,
      accountId: normalized.account.accountId,
      orders: tailOrders
        .toSorted((left, right) => (left.brokerOrderId < right.brokerOrderId ? -1 : 1))
        .map(stripOrderObservedAt),
    }),
  )
  expect(tailHash).toBe(expectedTailHash)

  // Updating per-poll observedAt on every tail order leaves tailHash unchanged (and hits the LRU cache).
  const repolledTailOrders = tailOrders.map((order) =>
    Object.freeze({ ...order, observedAt: '2026-10-25T00:00:03.000Z' }),
  )
  expect(Result.getOrThrow(settledOrderTailHash(normalized.account.accountId, repolledTailOrders))).toBe(tailHash)
  // Changing a semantic field or accountId changes tailHash.
  const mutatedTailOrders = tailOrders.map((order, index) =>
    index === 0 ? Object.freeze({ ...order, filledQuantityAtoms: '1' }) : order,
  )
  expect(Result.getOrThrow(settledOrderTailHash(normalized.account.accountId, mutatedTailOrders))).not.toBe(tailHash)
  expect(Result.getOrThrow(settledOrderTailHash('other-account', tailOrders))).not.toBe(tailHash)

  const settledOrderTail = {
    tailHash,
    orderCount: tailOrders.length,
    latestObservedAt: snapshot.history.orders.observedAt,
  }

  for (const orders of [Object.freeze(workingOrders), [] as const]) {
    const state = {
      account: normalized.account.account,
      positions: normalized.positions.positions.map((event) => event.position),
      positionsObservedAt: normalized.positions.observedAt,
      orders,
      ordersObservedAt: snapshot.history.orders.observedAt,
      settledOrderTail,
      accountingHash: 'a'.repeat(64),
    }
    const clonedState = structuredClone(state)
    const fastHash = Result.getOrThrow(reconciledStateHash(state))
    const uncachedHash = Result.getOrThrow(reconciledStateHash(clonedState))
    const expectedBrokerStateHash = Result.getOrThrow(
      canonicalHashV1Result({
        schemaVersion: brokerStateV2SchemaVersion,
        account: clonedState.account,
        positions: clonedState.positions,
        positionsObservedAt: clonedState.positionsObservedAt,
        orders: clonedState.orders,
        ordersObservedAt: clonedState.ordersObservedAt,
        settledOrderTail: clonedState.settledOrderTail,
      }),
    )
    const expectedStateHash = Result.getOrThrow(
      canonicalHashV1Result({
        schemaVersion: 'bayn.paper-risk-reconciled-state.v1',
        brokerStateHash: expectedBrokerStateHash,
        accountingHash: clonedState.accountingHash,
      }),
    )
    expect(fastHash).toBe(uncachedHash)
    expect(fastHash).toBe(expectedStateHash)
  }
})

test('protection child duplicate comparison rejects every single differing field and extra key', () => {
  const { snapshot, bindings } = normalizationFixture(1)
  const parent = snapshot.history.orders.rows[0]
  if (parent === undefined || parent.value.legs?.[0] === undefined) throw new Error('missing bracket parent')
  const child = parent.value.legs[0]
  const withIdenticalRow = {
    ...snapshot,
    history: {
      ...snapshot.history,
      orders: {
        ...snapshot.history.orders,
        rows: [parent, { ...parent, value: structuredClone(child) }],
      },
    },
  }
  expect(Result.isSuccess(normalizeSnapshot(withIdenticalRow, bindings))).toBe(true)

  const mutations: Record<string, unknown>[] = [
    { symbol: 'MSFT' },
    { side: child.side === OrderSide.Buy ? OrderSide.Sell : OrderSide.Buy },
    { status: child.status === OrderStatus.Canceled ? OrderStatus.Filled : OrderStatus.Canceled },
    { filledQuantityAtoms: '1000000000' },
    { limitPriceMicros: '999999000' },
    { stopPriceMicros: '888888000' },
    { unexpectedExtraKey: true },
  ]
  for (const patch of mutations) {
    const mutatedChild = { ...structuredClone(child), ...patch }
    const conflicting = {
      ...snapshot,
      history: {
        ...snapshot.history,
        orders: {
          ...snapshot.history.orders,
          rows: [parent, { ...parent, value: mutatedChild }],
        },
      },
    }
    expect(Result.isFailure(normalizeSnapshot(conflicting, bindings))).toBe(true)
  }
})
