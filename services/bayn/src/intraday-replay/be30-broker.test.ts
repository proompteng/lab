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
