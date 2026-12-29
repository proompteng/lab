import { Chunk, Effect, Option, Result, SynchronizedRef } from 'effect'

import { TradeActivityType, type FeeActivity, type FillActivity } from '../../broker/alpaca/model'
import {
  alpacaOrderSideToContract,
  alpacaOrderTypeToContract,
  alpacaTimeInForceToContract,
  contractOrderStatusToAlpaca,
} from '../../broker/alpaca/wire-adapters'
import { OrderSide, OrderStatus, OrderType, TimeInForce, isEquityShortProtection } from '../../execution/contracts'
import type { IntradayQuote } from '../../market-data/intraday/model'
import type { ObservedMarketValue } from '../../market-data/streaming/projection'
import { numberToMicros } from '../../strategy/execution-model/fixed-point'
import { utcInstantFromEpochMillis } from '../../time'
import { makeReplayOrderExecution, replayQuoteRejection, type ReplayQuoteRejection } from '../broker-execution-evidence'
import { replayFeeActivity } from '../broker-fees'
import { equityStopTradeQuote } from '../equity-execution-tape'
import type { ReplayExecutionOutcome } from '../execution-core'
import { applyReplayFill } from '../ledger'
import { consumedQuoteLiquidity, reconcileProtectionGroups } from './protection-groups'
import {
  ReplayBrokerFailure,
  isOpenOrder,
  type ReplayBrokerEnv,
  type ReplayBrokerFill,
  type ReplayOrder,
} from './types'

export const makeBrokerSettlementOps = (env: ReplayBrokerEnv) => {
  const {
    config,
    accountId,
    equityTape,
    usesEquityTape,
    quoteProtocol,
    state,
    expireOrders,
    retainState,
    executeQuote,
  } = env

  const settleOrder = (
    brokerOrderId: string,
    arrivedAt: string,
    quote: ObservedMarketValue<IntradayQuote> | undefined,
    unavailableReason: ReplayQuoteRejection | 'outside-regular-session' | null,
    initialArrival = false,
    stopTradeIndex?: number,
  ) =>
    SynchronizedRef.updateEffect(state, (current) =>
      Effect.fromResult(
        Result.gen(function* () {
          const record = current.orders.find((entry) => entry.order.brokerOrderId === brokerOrderId)
          if (
            record === undefined ||
            !isOpenOrder(record.order) ||
            (!initialArrival && record.order.firstArrivedAt === undefined)
          )
            return current
          const latest = Option.getOrUndefined(Chunk.last(record.executions))
          if (
            quote !== undefined &&
            latest?.quote !== null &&
            latest?.quote !== undefined &&
            latest.quote.sourceTopic === quote.value.sourceTopic &&
            latest.quote.sourcePartition === quote.value.sourcePartition &&
            latest.quote.sourceOffset === quote.value.sourceOffset &&
            latest.quote.availableAtMs === quote.availableAtMs
          )
            return current
          let previous =
            initialArrival && record.order.firstArrivedAt === undefined
              ? { ...record.order, firstArrivedAt: arrivedAt, updatedAt: arrivedAt, observedAt: arrivedAt }
              : record.order
          const acceptedWithoutTrigger = () =>
            previous === record.order
              ? current
              : {
                  ...current,
                  orders: current.orders.map((entry) =>
                    entry.order.brokerOrderId === brokerOrderId ? { ...entry, order: previous } : entry,
                  ),
                }
          if (
            alpacaOrderTypeToContract(previous.orderType) === OrderType.StopLimit &&
            previous.stopTriggeredAt === undefined
          ) {
            if (unavailableReason !== null || quote === undefined) return acceptedWithoutTrigger()
            const stop = previous.stopPriceMicros ?? '0'
            const previousSide = alpacaOrderSideToContract(previous.side)
            if (equityTape !== undefined && usesEquityTape(previous.symbol)) {
              if (
                stopTradeIndex === undefined ||
                equityStopTradeQuote({
                  tape: equityTape,
                  index: stopTradeIndex,
                  symbol: previous.symbol,
                  side: previousSide,
                  stopMicros: stop,
                  atMs: Date.parse(arrivedAt),
                  maximumQuoteAgeMs: config.protocol.maximumQuoteAgeMs,
                }) !== quote
              )
                return acceptedWithoutTrigger()
            } else {
              const buy = previousSide === OrderSide.Buy
              const price = yield* numberToMicros(
                buy ? quote.value.askPrice : quote.value.bidPrice,
                'stop trigger quote',
              )
              if (buy ? price < BigInt(stop) : price > BigInt(stop)) return acceptedWithoutTrigger()
            }
            previous = { ...previous, stopTriggeredAt: arrivedAt }
          }
          const remaining = BigInt(previous.quantityAtoms) - BigInt(previous.filledQuantityAtoms)
          const executionIndex = record.executions.length + 1
          const arrival = {
            submittedAt: previous.submittedAt,
            arrivedAt,
            maximumQuoteAgeMs: config.protocol.maximumQuoteAgeMs,
            quote,
          }
          let outcome:
            | ReplayExecutionOutcome
            | {
                readonly status: 'unavailable'
                readonly reason: ReplayQuoteRejection | 'outside-regular-session'
              }
          if (unavailableReason !== null) outcome = { status: 'unavailable', reason: unavailableReason }
          else {
            if (quote === undefined)
              return yield* Result.fail(new ReplayBrokerFailure({ message: 'Validated arrival quote is missing' }))
            const consumed = consumedQuoteLiquidity(current.ledger.fills, previous.symbol, previous.side, {
              topic: quote.value.sourceTopic,
              partition: quote.value.sourcePartition,
              offset: quote.value.sourceOffset,
              availableAtMs: quote.availableAtMs,
            })
            outcome = yield* executeQuote(
              previous.side,
              remaining.toString(),
              previous.limitPriceMicros,
              quote.value,
              consumed,
            )
          }
          let execution = makeReplayOrderExecution({
            ...arrival,
            outcome,
            ...(stopTradeIndex === undefined ? {} : { stopTradeIndex }),
          })
          const day = alpacaTimeInForceToContract(previous.timeInForce) !== TimeInForce.ImmediateOrCancel
          let order: ReplayOrder = day
            ? { ...previous, observedAt: arrivedAt, updatedAt: arrivedAt }
            : {
                ...previous,
                observedAt: arrivedAt,
                updatedAt: arrivedAt,
                canceledAt: arrivedAt,
                status: contractOrderStatusToAlpaca(OrderStatus.Canceled),
              }
          let nextLedger = current.ledger
          let fees: readonly FeeActivity[] = current.fees
          let fills: readonly FillActivity[] = current.fills
          if (outcome.status === 'filled' && quote !== undefined) {
            const fill: ReplayBrokerFill = {
              ...(isEquityShortProtection(
                (previous.parentBrokerOrderId === undefined
                  ? previous
                  : current.orders.find((value) => value.order.brokerOrderId === previous.parentBrokerOrderId)?.order
                )?.nativeProtection,
              ) ||
              current.ledger.positions.some(
                (position) => position.symbol === previous.symbol && BigInt(position.quantityAtoms) < 0n,
              )
                ? { inventorySide: 'SHORT' as const }
                : {}),
              executionIndex,
              symbol: previous.symbol,
              side: previous.side,
              observedAt: arrivedAt,
              quantityAtoms: outcome.filledQuantityAtoms.toString(),
              priceMicros: outcome.fillPriceMicros.toString(),
              notionalMicros: outcome.fillNotionalMicros.toString(),
              brokerOrderId,
              clientOrderId: previous.clientOrderId,
              quoteSource: {
                topic: quote.value.sourceTopic,
                partition: quote.value.sourcePartition,
                offset: quote.value.sourceOffset,
                availableAtMs: quote.availableAtMs,
              },
            }
            const applied = applyReplayFill(
              current.ledger,
              fill,
              remaining.toString(),
              config.protocol.executionModel,
              config.assumptions.feeMultiplierPpm,
            )
            if (Result.isFailure(applied)) {
              if (
                applied.failure._tag !== 'IntradayReplayLedgerOversell' &&
                applied.failure._tag !== 'IntradayReplayLedgerInsufficientCash'
              )
                return yield* Result.fail(
                  new ReplayBrokerFailure({ message: 'Replay fill accounting failed', cause: applied.failure }),
                )
              order = {
                ...previous,
                status: contractOrderStatusToAlpaca(OrderStatus.Rejected),
                failedAt: arrivedAt,
                updatedAt: arrivedAt,
                observedAt: arrivedAt,
              }
              execution = {
                ...execution,
                outcome: {
                  status: 'rejected',
                  reason: applied.failure._tag === 'IntradayReplayLedgerOversell' ? 'oversell' : 'insufficient-cash',
                },
              }
            } else {
              nextLedger = applied.success
              const fee = replayFeeActivity(
                accountId,
                fill,
                current.ledger.executionFeesMicros,
                nextLedger.executionFeesMicros,
                config.assumptions.feeMultiplierPpm,
              )
              if (fee !== null) fees = [...current.fees, fee]
              const totalQuantity = BigInt(previous.filledQuantityAtoms) + outcome.filledQuantityAtoms
              const totalNotional = nextLedger.fills
                .filter((value) => value.brokerOrderId === brokerOrderId)
                .reduce((sum, value) => sum + BigInt(value.notionalMicros), 0n)
              const complete = totalQuantity === BigInt(previous.quantityAtoms)
              order = {
                ...previous,
                observedAt: arrivedAt,
                updatedAt: arrivedAt,
                filledAt: arrivedAt,
                ...(complete || day ? {} : { canceledAt: arrivedAt }),
                status: contractOrderStatusToAlpaca(
                  complete ? OrderStatus.Filled : day ? OrderStatus.PartiallyFilled : OrderStatus.Canceled,
                ),
                filledQuantityAtoms: totalQuantity.toString(),
                filledAveragePriceMicros: (
                  (totalNotional * 1_000_000_000n + totalQuantity / 2n) /
                  totalQuantity
                ).toString(),
              }
              fills = [
                ...current.fills,
                {
                  accountId,
                  activityId: `fill::${String(current.fills.length).padStart(16, '0')}::${brokerOrderId}::${executionIndex}`,
                  cumulativeQuantityAtoms: order.filledQuantityAtoms,
                  leavesQuantityAtoms: (BigInt(previous.quantityAtoms) - totalQuantity).toString(),
                  priceAtoms: (outcome.fillPriceMicros * 1000n).toString(),
                  quantityAtoms: outcome.filledQuantityAtoms.toString(),
                  side: previous.side,
                  symbol: previous.symbol,
                  transactionTime: arrivedAt,
                  brokerOrderId,
                  type: complete ? TradeActivityType.Fill : TradeActivityType.PartialFill,
                  orderStatus: order.status,
                },
              ]
            }
          }
          // The bound SIP tape retains intervening quotes. Keep the first arrival and
          // one receipt for each run of limit-price misses in the append-only journal.
          const repeatedRestingMiss =
            usesEquityTape(previous.symbol) &&
            day &&
            record.executions.length > 1 &&
            latest !== undefined &&
            latest.stopTradeIndex === undefined &&
            latest.outcome.status === 'unfilled' &&
            latest.outcome.reason === 'adverse-price-exceeds-limit' &&
            execution.stopTradeIndex === undefined &&
            execution.outcome.status === 'unfilled' &&
            execution.outcome.reason === latest.outcome.reason
          const executions = repeatedRestingMiss ? record.executions : Chunk.append(record.executions, execution)
          return {
            ...current,
            ledger: nextLedger,
            fees,
            fills,
            orders: reconcileProtectionGroups(
              current.orders.map((entry) =>
                entry.order.brokerOrderId === brokerOrderId ? { ...entry, order, executions } : entry,
              ),
              arrivedAt,
            ),
          }
        }),
      ).pipe(Effect.tap((next) => (next === current ? Effect.void : retainState(next, arrivedAt)))),
    )

  const settleOrderAndChildren = (
    brokerOrderId: string,
    arrivedAt: string,
    quote: ObservedMarketValue<IntradayQuote> | undefined,
    unavailableReason: ReplayQuoteRejection | 'outside-regular-session' | null,
    initialArrival = false,
  ) =>
    Effect.gen(function* () {
      yield* settleOrder(brokerOrderId, arrivedAt, quote, unavailableReason, initialArrival)
      const current = yield* SynchronizedRef.get(state)
      for (const { order } of current.orders) {
        if (order.parentBrokerOrderId === brokerOrderId && order.firstArrivedAt !== undefined && isOpenOrder(order))
          yield* settleOrder(order.brokerOrderId, arrivedAt, quote, unavailableReason)
      }
    })

  const observeQuote = (atMs: number, quote: ObservedMarketValue<IntradayQuote> | null) =>
    Effect.gen(function* () {
      if (!Number.isSafeInteger(atMs) || (quote !== null && quote.availableAtMs !== atMs))
        return yield* new ReplayBrokerFailure({ message: 'Replay broker market availability is invalid' })
      yield* expireOrders(atMs)
      if (quote === null) return
      const current = yield* SynchronizedRef.get(state)
      for (const record of current.orders) {
        const order = record.order
        if (
          !isOpenOrder(order) ||
          order.symbol !== quote.value.symbol ||
          alpacaTimeInForceToContract(order.timeInForce) === TimeInForce.ImmediateOrCancel ||
          order.firstArrivedAt === undefined ||
          Date.parse(order.firstArrivedAt) > atMs
        )
          continue
        const previous = Option.getOrUndefined(Chunk.last(record.executions))
        if (
          (previous !== undefined && Date.parse(previous.arrivedAt) > atMs) ||
          (usesEquityTape(order.symbol) && Date.parse(order.updatedAt) > atMs) ||
          (previous?.quote?.sourceTopic === quote.value.sourceTopic &&
            previous.quote.sourcePartition === quote.value.sourcePartition &&
            previous.quote.sourceOffset === quote.value.sourceOffset &&
            previous.quote.availableAtMs === quote.availableAtMs)
        )
          continue
        yield* settleOrderAndChildren(
          order.brokerOrderId,
          utcInstantFromEpochMillis(atMs),
          quote,
          replayQuoteRejection(quote, order.symbol, atMs, quoteProtocol(order.symbol)),
        )
      }
    })

  const observeMarket = (atMs: number, quote: ObservedMarketValue<IntradayQuote> | null) =>
    observeQuote(atMs, quote !== null && usesEquityTape(quote.value.symbol) ? null : quote)

  const observeEquityExecution = (index: number) =>
    Effect.gen(function* () {
      const event = equityTape?.entry(index)
      if (event === undefined)
        return yield* new ReplayBrokerFailure({ message: 'Equity execution event is outside the bound tape' })
      if (event.kind === 'quote') return yield* observeQuote(event.atMs, event.quote)
      yield* expireOrders(event.atMs)
      if (event.quote === undefined) return
      for (const { order } of (yield* SynchronizedRef.get(state)).orders) {
        if (
          order.symbol === event.symbol &&
          alpacaOrderTypeToContract(order.orderType) === OrderType.StopLimit &&
          order.stopTriggeredAt === undefined &&
          order.firstArrivedAt !== undefined &&
          Date.parse(order.firstArrivedAt) <= event.atMs &&
          isOpenOrder(order)
        )
          yield* settleOrder(
            order.brokerOrderId,
            utcInstantFromEpochMillis(event.atMs),
            event.quote,
            null,
            false,
            index,
          )
      }
    })

  return {
    settleOrder,
    settleOrderAndChildren,
    observeQuote,
    observeMarket,
    observeEquityExecution,
  }
}

export type BrokerSettlementOps = ReturnType<typeof makeBrokerSettlementOps>
