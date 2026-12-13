import { expect, test } from 'bun:test'
import { Effect, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { OrderCollection, OrderStatus, OrderType } from '../broker/alpaca/model'
import { makeBe30Command, reproduceBe30Plan } from '../execution/be30'
import { be30Basis, be30Snapshot } from '../execution/be30.test-support'
import { replayOrderReceipts } from '../system-assessment/replay-order-receipts'
import { makeReplayBroker } from './broker'
import { makeReplayBrokerCheckpoint, restoreReplayBrokerCheckpoint } from './broker-checkpoint'
import { dayBrokerConfig, dayOrder, quote, start } from './day-order.test-support'

test('v47 replay delivers BE30 after routing, restores both links and fills only the amended stop', async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(start)
      const initial = dayBrokerConfig([quote(0, 100, 5, '0')])
      const config = { ...initial, protocol: { ...initial.protocol, stopReplacement: 'BE30' as const } }
      const broker = yield* makeReplayBroker(config)
      const entry = dayOrder(broker.accountId, 5)
      const protection = {
        _tag: 'Bracket' as const,
        stopPriceMicros: '99000000',
        stopLimitPriceMicros: '98950000',
        profitLimitPriceMicros: '102000000',
      }
      const { order } = yield* broker.mutation.submit({ ...entry, protection })
      const at = (ms: number) => new Date(start + ms).toISOString()
      yield* TestClock.setTime(start + 123000)
      const group = (yield* broker.read.orderById(order.brokerOrderId)).value
      const profit = group.legs?.find((leg) => leg.orderType === OrderType.Limit)
      const stop = group.legs?.find((leg) => leg.orderType === OrderType.StopLimit)
      if (!stop || !profit || !group.filledAt) throw Error('Expected filled bracket')
      const sample = be30Snapshot('LONG')
      const command = Result.getOrThrow(
        makeBe30Command(
          {
            ...be30Basis,
            intentId: entry.intentId,
            authorityGenerationHash: entry.authorityGenerationHash,
            cycleId: entry.cycleId,
            entryDecisionHash: entry.decisionHash,
            accountId: broker.accountId,
            parentBrokerOrderId: group.brokerOrderId,
            profitBrokerOrderId: profit.brokerOrderId,
            profitClientOrderId: profit.clientOrderId,
            validUntil: at(128000),
          },
          {
            ...sample,
            asOf: at(123000),
            entry: { ...sample.entry, filledAt: group.filledAt },
            quote: { ...sample.quote, observedAt: at(123000) },
            protection: {
              ...sample.protection,
              observedAt: at(123000),
              identity: {
                brokerOrderId: stop.brokerOrderId,
                currentClientOrderId: stop.clientOrderId,
                existingClientOrderIds: [group.clientOrderId, profit.clientOrderId],
              },
            },
            completedBarMfe: { throughAt: at(120000), peakPriceMicros: 100_300_000n },
          },
        ),
      )
      if (!command || !broker.mutation.replaceStopOrder) throw Error('Missing v47 replacement support')
      const input = {
        request: Result.getOrThrow(reproduceBe30Plan(command)).plan.replaceInput,
        expectedQuantityAtoms: entry.quantityAtoms,
        parentBrokerOrderId: group.brokerOrderId,
        priorTakeProfitLeg: profit,
        be30: command,
      }
      const receipt = yield* broker.mutation.replaceStopOrder(input)
      expect(receipt.replacementStop).toMatchObject({
        replaces: stop.brokerOrderId,
        stopPriceMicros: '100050000',
        observedAt: at(123100),
      })
      const replacement = receipt.replacementStop.brokerOrderId
      expect(receipt.priorStop).toMatchObject({ status: OrderStatus.Replaced, replacedBy: replacement })
      const checkpoint = yield* broker.checkpoint
      expect(Result.isFailure(restoreReplayBrokerCheckpoint(checkpoint, initial))).toBe(true)
      const tampered = {
        ...checkpoint.state,
        orders: checkpoint.state.orders.map((row) =>
          row.order.brokerOrderId === replacement
            ? { ...row, order: { ...row.order, stopPriceMicros: '100060000' } }
            : row,
        ),
      }
      expect(Result.isFailure(makeReplayBrokerCheckpoint(config, tampered, checkpoint.observedAt))).toBe(true)
      const restored = yield* makeReplayBroker({
        ...config,
        restoreCheckpoint: { value: checkpoint, expectedHash: checkpoint.checkpointHash },
      })
      const open = (yield* restored.read.orders({ status: OrderCollection.Open })).value
      expect(open.map((o) => o.brokerOrderId).sort()).toEqual([profit.brokerOrderId, replacement].sort())
      const history = (yield* restored.read.orders({ status: OrderCollection.All })).value
      expect(history.find((o) => o.brokerOrderId === group.brokerOrderId)?.legs).toHaveLength(2)
      expect(history.find((o) => o.brokerOrderId === stop.brokerOrderId)?.replacedBy).toBe(replacement)
      if (!restored.mutation.replaceStopOrder) throw Error('Lost v47 replacement support')
      expect(Result.isFailure(yield* restored.mutation.replaceStopOrder(input).pipe(Effect.result))).toBe(true)
      yield* TestClock.setTime(start + 124000)
      yield* restored.observeMarket(start + 124000, quote(124000, 100.04, 5, '1'))
      const final = (yield* restored.checkpoint).state
      const parent = final.orders.find((row) => row.order.brokerOrderId === order.brokerOrderId)
      if (!parent) throw Error('Missing original bracket')
      const children = final.orders.filter((row) => row.order.parentBrokerOrderId === order.brokerOrderId)
      const assess = (orders: typeof children) =>
        replayOrderReceipts(
          parent,
          orders,
          {
            intentId: entry.intentId,
            decisionId: entry.decisionHash,
            authorityGenerationHash: entry.authorityGenerationHash,
          },
          config.runId,
          'v47',
        )
      const { childReceipts } = Result.getOrThrow(assess(children))
      expect(childReceipts.find((row) => row.order.brokerOrderId === stop.brokerOrderId)?.be30).toEqual(command)
      expect(childReceipts.find((row) => row.order.brokerOrderId === replacement)?.order.stopPriceMicros).toBe(
        command.stopPriceMicros,
      )
      expect(Result.isFailure(assess(children.map(({ be30: _command, ...row }) => row)))).toBe(true)
      expect(final.ledger.positions).toEqual([])
      expect(final.fills.map((fill) => fill.brokerOrderId)).toEqual([group.brokerOrderId, replacement])
      expect(final.orders.find((row) => row.order.brokerOrderId === profit.brokerOrderId)?.order.status).toBe(
        OrderStatus.Canceled,
      )
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  )
})

test('multi-bracket snapshot grouping separates BE30 replaced stops from active sibling legs', async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(start)
      const retained = [quote(0, 100, 100, '0')]
      const initial = dayBrokerConfig(retained)
      const config = { ...initial, protocol: { ...initial.protocol, stopReplacement: 'BE30' as const } }
      const broker = yield* makeReplayBroker(config)
      const protection = {
        _tag: 'Bracket' as const,
        stopPriceMicros: '99000000',
        stopLimitPriceMicros: '98950000',
        profitLimitPriceMicros: '102000000',
      }
      const at = (ms: number) => new Date(start + ms).toISOString()

      // Bracket 1: closed via target fill
      const entry1 = { ...dayOrder(broker.accountId, 5), clientOrderId: 'be30-multi-1' }
      const br1 = yield* broker.mutation.submit({ ...entry1, protection })
      const qTarget1 = quote(10_000, 102.05, 10, '1')
      retained.push(qTarget1)
      yield* TestClock.setTime(start + 10_000)
      yield* broker.observeMarket(start + 10_000, qTarget1)

      // Bracket 2: active, receives BE30 stop replacement
      const qEntry2 = quote(20_000, 100, 10, '2')
      retained.push(qEntry2)
      yield* TestClock.setTime(start + 20_000)
      yield* broker.observeMarket(start + 20_000, qEntry2)
      const entry2 = { ...dayOrder(broker.accountId, 5), clientOrderId: 'be30-multi-2', createdAt: at(20_000) }
      const br2 = yield* broker.mutation.submit({ ...entry2, protection })

      // Bracket 3: active, NOT replaced
      const qEntry3 = quote(30_000, 100, 10, '3')
      retained.push(qEntry3)
      yield* TestClock.setTime(start + 30_000)
      yield* broker.observeMarket(start + 30_000, qEntry3)
      const entry3 = { ...dayOrder(broker.accountId, 5), clientOrderId: 'be30-multi-3', createdAt: at(30_000) }
      const br3 = yield* broker.mutation.submit({ ...entry3, protection })

      yield* TestClock.setTime(start + 183_000)
      const group2 = (yield* broker.read.orderById(br2.order.brokerOrderId)).value
      const profit2 = group2.legs?.find((leg) => leg.orderType === OrderType.Limit)
      const stop2 = group2.legs?.find((leg) => leg.orderType === OrderType.StopLimit)
      if (!stop2 || !profit2 || !group2.filledAt) throw Error('Expected filled bracket 2')
      const sample = be30Snapshot('LONG')
      const command = Result.getOrThrow(
        makeBe30Command(
          {
            ...be30Basis,
            intentId: entry2.intentId,
            authorityGenerationHash: entry2.authorityGenerationHash,
            cycleId: entry2.cycleId,
            entryDecisionHash: entry2.decisionHash,
            accountId: broker.accountId,
            parentBrokerOrderId: group2.brokerOrderId,
            profitBrokerOrderId: profit2.brokerOrderId,
            profitClientOrderId: profit2.clientOrderId,
            validUntil: at(188_000),
          },
          {
            ...sample,
            asOf: at(183_000),
            entry: { ...sample.entry, filledAt: group2.filledAt },
            quote: { ...sample.quote, observedAt: at(183_000) },
            protection: {
              ...sample.protection,
              observedAt: at(183_000),
              identity: {
                brokerOrderId: stop2.brokerOrderId,
                currentClientOrderId: stop2.clientOrderId,
                existingClientOrderIds: [group2.clientOrderId, profit2.clientOrderId],
              },
            },
            completedBarMfe: { throughAt: at(180_000), peakPriceMicros: 100_300_000n },
          },
        ),
      )
      if (!command || !broker.mutation.replaceStopOrder) throw Error('Missing BE30 replacement support')
      const repl = yield* broker.mutation.replaceStopOrder({
        request: Result.getOrThrow(reproduceBe30Plan(command)).plan.replaceInput,
        expectedQuantityAtoms: entry2.quantityAtoms,
        parentBrokerOrderId: group2.brokerOrderId,
        priorTakeProfitLeg: profit2,
        be30: command,
      })

      // Verify grouped order snapshot across all three brackets + replaced stop
      const history = (yield* broker.read.orders({ status: OrderCollection.All, limit: 500 })).value
      expect(history).toHaveLength(4)
      const h1 = history.find((o) => o.brokerOrderId === br1.order.brokerOrderId)
      const h2 = history.find((o) => o.brokerOrderId === br2.order.brokerOrderId)
      const h3 = history.find((o) => o.brokerOrderId === br3.order.brokerOrderId)
      const hReplaced = history.find((o) => o.brokerOrderId === stop2.brokerOrderId)
      expect(h1?.legs).toHaveLength(2)
      expect(h2?.legs?.map((l) => l.brokerOrderId)).toEqual([profit2.brokerOrderId, repl.replacementStop.brokerOrderId])
      expect(h3?.legs).toHaveLength(2)
      expect(hReplaced?.status).toBe(OrderStatus.Replaced)
      expect(hReplaced?.legs).toBeUndefined()

      // Trigger bracket 2's amended stop (100.05) -> bracket 2 closes while bracket 3 stays open and untouched
      const qStop2 = quote(185_000, 100.04, 10, '4')
      retained.push(qStop2)
      yield* TestClock.setTime(start + 185_000)
      yield* broker.observeMarket(start + 185_000, qStop2)
      const openAfter = (yield* broker.read.orders({ status: OrderCollection.Open, limit: 500 })).value
      expect(openAfter.map((o) => o.parentBrokerOrderId)).toEqual([br3.order.brokerOrderId, br3.order.brokerOrderId])

      const cp = yield* broker.checkpoint
      const restored = yield* makeReplayBroker({
        ...config,
        restoreCheckpoint: { value: cp, expectedHash: cp.checkpointHash },
      })
      expect((yield* restored.checkpoint).checkpointHash).toBe(cp.checkpointHash)
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  )
})
