import { expect, test } from 'bun:test'
import { Result } from 'effect'

import {
  AssetClass,
  OrderClass,
  OrderType,
  OrderSide,
  OrderStatus,
  TimeInForce,
  type Order,
} from '../broker/alpaca/model'
import { observedBrokerSnapshotFixture } from '../broker/alpaca/observed-snapshot.fixture'
import { canonicalHashV1Result } from '../hash'
import { normalizeSnapshot } from '../simulation-reconciliation/broker-normalization'
import type { ReconciliationPassResult } from '../reconciler'
import { decodeBe30Command, makeBe30Command } from './be30'
import { be30Basis, be30Snapshot } from './be30.test-support'
import { OrderStatus as Status } from './contracts'
import { reconciledOpenProtectionOrders } from './reconciled-protection-orders'

const historyFixture = (side: 'LONG' | 'SHORT') => {
  const snapshot = be30Snapshot(side)
  const command = Result.getOrThrow(makeBe30Command(be30Basis, snapshot))
  const { identity, takeProfit, stopPriceMicros, stopLimitPriceMicros } = snapshot.protection
  if (!command || !identity || !takeProfit) throw new Error('Missing stop identity')
  const { symbol, asOf: at } = snapshot
  const { intentId, accountId, parentBrokerOrderId, profitBrokerOrderId, profitClientOrderId } = command
  const { snapshot: cut } = observedBrokerSnapshotFixture(accountId, at)
  const short = side === 'SHORT'
  const quantityAtoms = snapshot.entry.filledQuantityAtoms.toString()
  const binding = {
    intentId,
    clientOrderId: 'bracket-client',
    symbol,
    quantityAtoms,
    be30: command,
    protection: {
      _tag: short ? ('EquityShortBracket' as const) : ('Bracket' as const),
      profitLimitPriceMicros: takeProfit.priceMicros.toString(),
      stopPriceMicros: stopPriceMicros.toString(),
      stopLimitPriceMicros: stopLimitPriceMicros.toString(),
    },
  }
  const parent: Order = {
    accountId,
    brokerOrderId: parentBrokerOrderId,
    clientOrderId: binding.clientOrderId,
    assetId: 'asset',
    symbol,
    assetClass: AssetClass.UsEquity,
    quantityAtoms,
    filledQuantityAtoms: quantityAtoms,
    status: OrderStatus.Filled,
    filledAveragePriceMicros: '100000000',
    limitPriceMicros: '100000000',
    createdAt: at,
    submittedAt: at,
    updatedAt: at,
    observedAt: at,
    orderClass: OrderClass.Bracket,
    orderType: OrderType.Limit,
    side: short ? OrderSide.Sell : OrderSide.Buy,
    timeInForce: TimeInForce.Day,
    extendedHours: false,
  }
  const { filledAveragePriceMicros: _price, ...base } = parent
  const profit: Order = {
    ...base,
    brokerOrderId: profitBrokerOrderId,
    clientOrderId: profitClientOrderId,
    filledQuantityAtoms: '0',
    status: OrderStatus.New,
    side: short ? OrderSide.Buy : OrderSide.Sell,
    parentBrokerOrderId,
    limitPriceMicros: binding.protection.profitLimitPriceMicros,
  }
  const original: Order = {
    ...profit,
    orderType: OrderType.StopLimit,
    brokerOrderId: identity.brokerOrderId,
    clientOrderId: identity.currentClientOrderId,
    stopPriceMicros: binding.protection.stopPriceMicros,
    limitPriceMicros: binding.protection.stopLimitPriceMicros,
  }
  const successor: Order = {
    ...original,
    brokerOrderId: 'successor',
    clientOrderId: command.replacementClientOrderId,
    replaces: original.brokerOrderId,
    stopPriceMicros: command.stopPriceMicros,
    limitPriceMicros: command.stopLimitPriceMicros,
  }
  const prior: Order = {
    ...original,
    status: OrderStatus.Replaced,
    replacedBy: successor.brokerOrderId,
    replacedAt: at,
  }
  const normalize = (nested: Order, other?: Order, target = profit) => {
    const rows = [{ value: { ...parent, legs: [nested, target] }, evidence: cut.account.evidence }]
    if (other !== undefined) {
      const { parentBrokerOrderId: _parent, ...flat } = other
      const at = new Date(Date.parse(other.observedAt) + 1).toISOString()
      return normalizeSnapshot(
        {
          ...cut,
          history: {
            ...cut.history,
            orders: {
              ...cut.history.orders,
              rows: [
                { value: { ...flat, observedAt: at }, evidence: { ...cut.account.evidence, observedAt: at } },
                ...rows,
              ],
            },
          },
        },
        [binding],
      )
    }
    return normalizeSnapshot({ ...cut, history: { ...cut.history, orders: { ...cut.history.orders, rows } } }, [
      binding,
    ])
  }
  return { normalize, command, original, prior, successor, profit, quantityAtoms, symbol }
}

for (const side of ['LONG', 'SHORT'] as const) {
  test(side + ' normalizes either nested stop history layout without counting the old stop as live', () => {
    const { normalize, command, prior, successor, quantityAtoms, symbol } = historyFixture(side)
    for (const [nested, flat] of [
      [prior, successor],
      [successor, prior],
    ] as const) {
      const { orderEvents, protectionGroups } = Result.getOrThrow(normalize(nested, flat))
      expect(orderEvents).toHaveLength(4)
      expect(orderEvents.find((row) => row.order.brokerOrderId === prior.brokerOrderId)?.order).toMatchObject({
        status: Status.Replaced,
        parentBrokerOrderId: be30Basis.parentBrokerOrderId,
        filledQuantityAtoms: '0',
        intentId: be30Basis.intentId,
      })
      expect(orderEvents.find((row) => row.order.brokerOrderId === successor.brokerOrderId)?.order).toMatchObject({
        status: Status.New,
        parentBrokerOrderId: be30Basis.parentBrokerOrderId,
        stopPriceMicros: successor.stopPriceMicros,
      })
      expect(protectionGroups[0]?.verifiedRatchet?.activeStopLeg.brokerOrderId).toBe(successor.brokerOrderId)
      expect(protectionGroups[0]?.be30?._tag).toBe('Verified')
      const openProtection = reconciledOpenProtectionOrders({
        brokerState: {
          account: { accountId: be30Basis.accountId },
          orders: orderEvents.map((row) => row.order),
          positions: [
            {
              accountId: command.accountId,
              symbol,
              quantityAtoms: side === 'SHORT' ? `-${quantityAtoms}` : quantityAtoms,
            },
          ],
        },
        protectionGroups,
      } as unknown as ReconciliationPassResult)
      expect(openProtection?.map((order) => order.brokerOrderId).toSorted()).toEqual(
        [successor.brokerOrderId, be30Basis.profitBrokerOrderId].toSorted(),
      )
    }
  })

  test(side + ' keeps uncertain dispatch distinct from broker acceptance and rejects corrupted history', () => {
    const { normalize, command, original, prior, successor, profit } = historyFixture(side)
    const pending = Result.getOrThrow(normalize(original))
    expect(pending.protectionGroups[0]?.be30?._tag).toBe('Reserved')
    expect(pending.protectionGroups[0]?.verifiedRatchet).toBeUndefined()
    for (const result of [
      normalize(prior),
      normalize(successor),
      normalize(successor, { ...prior, filledQuantityAtoms: '1' }),
      normalize(successor, { ...prior, replacedBy: 'unrelated' }),
      normalize(prior, { ...successor, replaces: 'unrelated' }),
      normalize(prior, { ...successor, clientOrderId: 'unrelated' }),
      normalize(successor, prior, { ...profit, clientOrderId: 'unrelated' }),
      normalize(successor, prior, { ...profit, limitPriceMicros: '102010000' }),
      normalize({ ...successor, limitPriceMicros: '1' }, prior),
    ])
      expect(Result.isFailure(result)).toBe(true)
    const hash = Result.getOrThrow(canonicalHashV1Result(command))
    expect(Result.isFailure(decodeBe30Command({ ...command, reconciliationId: '0'.repeat(64) }, hash))).toBe(true)
    expect(Result.getOrThrow(decodeBe30Command(JSON.parse(JSON.stringify(command)), hash))).toEqual(command)
  })

  test(side + ' accounts for post-PATCH partial profit and terminal fills without claiming a new working pair', () => {
    const { normalize, prior, successor, profit } = historyFixture(side)
    const partial = Result.getOrThrow(
      normalize({ ...successor, quantityAtoms: '3000000000' }, prior, {
        ...profit,
        status: OrderStatus.PartiallyFilled,
        filledQuantityAtoms: '2000000000',
      }),
    )
    expect(partial.protectionGroups[0]?.verifiedRatchet).toBeUndefined()
    expect(partial.protectionGroups[0]?.be30).toMatchObject({
      _tag: 'Verified',
      stopPriceMicros: successor.stopPriceMicros,
    })
    const terminal = Result.getOrThrow(
      normalize({ ...successor, status: OrderStatus.Filled, filledQuantityAtoms: '5000000000' }, prior, {
        ...profit,
        status: OrderStatus.Canceled,
      }),
    )
    expect(terminal.protectionGroups[0]?.verifiedRatchet).toBeUndefined()
    expect(
      terminal.orderEvents.find((event) => event.order.brokerOrderId === successor.brokerOrderId)?.order.status,
    ).toBe(Status.Filled)
  })
}
