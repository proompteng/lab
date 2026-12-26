import { Clock, Effect, Schema } from 'effect'

import { PositionSide, type Position } from '../../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../../broker/alpaca/normalizers'
import { intradayInstantNanos } from '../../market-data/intraday/time'
import { UtcInstantSchema, strictParseOptions } from '../../schemas'
import { notionalMicros, numberToMicros } from '../../strategy/execution-model/fixed-point'
import { quoteLiquidityKey, replayQuantityAtFill, type ReplayBrokerCheckpoint } from '../broker-checkpoint'
import { applyReplayFill, createReplayLedger } from '../ledger'
import {
  ReplayBrokerFailure,
  isOpenOrder,
  type ReplayBrokerEnv,
  type ReplayBrokerFill,
  type ReplayBrokerOrder,
  type ReplayBrokerState,
  type ReplayOrder,
  type ReplayValuationEvidence,
} from './types'

export const makeBrokerValuationOps = (env: ReplayBrokerEnv) => {
  const {
    config,
    accountId,
    startedAtMs,
    quoteAt,
    asset,
    quoteUsable,
    valuationQuoteUsable,
    referenceSessions,
    now,
    readState,
    updateCommittedState,
    executeQuote,
  } = env

  const closingEquity = (
    current: Pick<ReplayBrokerState, 'ledger'> & { readonly orders: readonly Pick<ReplayBrokerOrder, 'order'>[] },
    closeAt: string,
  ) =>
    Effect.gen(function* () {
      let closingLedger = yield* Effect.fromResult(createReplayLedger<ReplayBrokerFill>(config.openingCashMicros))
      const ordersById = new Map<string, ReplayOrder>()
      for (let i = 0; i < current.orders.length; i += 1) {
        const order = current.orders[i]!.order
        if (!ordersById.has(order.brokerOrderId)) ordersById.set(order.brokerOrderId, order)
      }
      for (const fill of current.ledger.fills) {
        if (fill.observedAt > closeAt) break
        const order = ordersById.get(fill.brokerOrderId)
        if (order === undefined || order.quantityAtoms === undefined)
          return yield* new ReplayBrokerFailure({ message: 'Session close has an unknown order' })
        closingLedger = yield* Effect.fromResult(
          applyReplayFill(
            closingLedger,
            fill,
            order.quantityAtoms,
            config.protocol.executionModel,
            config.assumptions.feeMultiplierPpm,
          ),
        )
      }
      let equity = BigInt(closingLedger.cashMicros)
      let valuationQualified = true
      for (const position of closingLedger.positions) {
        const atMs = Date.parse(closeAt)
        const quote = yield* quoteAt(position.symbol, atMs, null)
        if (!valuationQuoteUsable(quote, position.symbol, atMs))
          return yield* new ReplayBrokerFailure({ message: 'Session close has no retained valuation quote' })
        const short = BigInt(position.quantityAtoms) < 0n
        if (
          !quoteUsable(quote, position.symbol, atMs) ||
          !Number.isFinite(short ? quote.value.askSize : quote.value.bidSize) ||
          (short ? quote.value.askSize : quote.value.bidSize) <= 0
        )
          valuationQualified = false
        const price = yield* Effect.fromResult(
          numberToMicros(short ? quote.value.askPrice : quote.value.bidPrice, 'mark.price'),
        )
        const magnitude = short ? -BigInt(position.quantityAtoms) : BigInt(position.quantityAtoms)
        const value = yield* Effect.fromResult(notionalMicros(magnitude, price))
        equity += short ? -value : value
      }
      return { equityMicros: equity.toString(), valuationQualified }
    })

  const verifyRestoredCheckpoint = (restored: ReplayBrokerCheckpoint) =>
    Effect.gen(function* () {
      const restoredOrdersById = new Map<string, ReplayOrder>()
      for (let i = 0; i < restored.state.orders.length; i += 1) {
        const order = restored.state.orders[i]!.order
        if (!restoredOrdersById.has(order.brokerOrderId)) restoredOrdersById.set(order.brokerOrderId, order)
      }
      const consumedLiquidity = new Map<string, bigint>()
      const filledQuantities = new Map<string, bigint>()
      for (const [fillIndex, fill] of restored.state.ledger.fills.entries()) {
        const order = restoredOrdersById.get(fill.brokerOrderId)
        const arrivedAtMs = Date.parse(fill.observedAt)
        const quote = yield* quoteAt(fill.symbol, arrivedAtMs, fill.quoteSource)
        if (
          order === undefined ||
          !quoteUsable(quote, fill.symbol, arrivedAtMs) ||
          arrivedAtMs < Date.parse(order.submittedAt) + config.assumptions.latencyMs ||
          quote.value.sourceTopic !== fill.quoteSource.topic ||
          quote.value.sourcePartition !== fill.quoteSource.partition ||
          quote.value.sourceOffset !== fill.quoteSource.offset ||
          quote.availableAtMs !== fill.quoteSource.availableAtMs
        )
          return yield* new ReplayBrokerFailure({ message: 'Restored fill has no matching retained arrival quote' })
        const liquidityKey = quoteLiquidityKey(fill.symbol, order.side, fill.quoteSource)
        const priorConsumption = consumedLiquidity.get(liquidityKey) ?? 0n
        const outcome = yield* Effect.fromResult(
          executeQuote(
            order.side,
            (
              replayQuantityAtFill(restored.state, order, fillIndex) - (filledQuantities.get(order.brokerOrderId) ?? 0n)
            ).toString(),
            order.limitPriceMicros,
            quote.value,
            priorConsumption,
          ),
        )
        if (
          outcome.status !== 'filled' ||
          outcome.filledQuantityAtoms.toString() !== fill.quantityAtoms ||
          outcome.fillPriceMicros.toString() !== fill.priceMicros ||
          outcome.fillNotionalMicros.toString() !== fill.notionalMicros
        )
          return yield* new ReplayBrokerFailure({ message: 'Restored fill differs from retained quote execution' })
        consumedLiquidity.set(liquidityKey, priorConsumption + BigInt(fill.quantityAtoms))
        filledQuantities.set(
          order.brokerOrderId,
          (filledQuantities.get(order.brokerOrderId) ?? 0n) + BigInt(fill.quantityAtoms),
        )
      }
      for (const close of restored.state.sessionCloses) {
        const calendar = yield* Effect.fromResult(
          normalizeMarketCalendarResult(
            config.calendar.filter((session) => session.date === close.sessionDate),
            { start: close.sessionDate, end: close.sessionDate },
          ),
        )
        const session = calendar.providerSessions[0]
        if (session === undefined) return yield* new ReplayBrokerFailure({ message: 'Restored close has no session' })
        const equity = yield* closingEquity(restored.state, session.regularCloseAt)
        if (equity.equityMicros !== close.equityMicros || equity.valuationQualified !== close.valuationQualified)
          return yield* new ReplayBrokerFailure({
            message: 'Restored closing equity differs from retained quotes and fills',
          })
      }
    })

  const markedPositions = Effect.gen(function* () {
    const current = yield* readState
    const observedAt = yield* now
    const marked = yield* Effect.forEach(current.ledger.positions, (position) =>
      Effect.gen(function* () {
        const metadata = asset(position.symbol)
        const quote = yield* quoteAt(position.symbol, Date.parse(observedAt), null)
        if (metadata === undefined || !valuationQuoteUsable(quote, position.symbol, Date.parse(observedAt)))
          return yield* new ReplayBrokerFailure({
            message: `Replay position mark unavailable for ${position.symbol}`,
          })
        const short = BigInt(position.quantityAtoms) < 0n
        const magnitude = short ? -BigInt(position.quantityAtoms) : BigInt(position.quantityAtoms)
        const price = yield* Effect.fromResult(
          numberToMicros(short ? quote.value.askPrice : quote.value.bidPrice, 'mark.price'),
        )
        const unsignedValue = yield* Effect.fromResult(notionalMicros(magnitude, price))
        const value = short ? -unsignedValue : unsignedValue
        const positionValue = {
          accountId,
          assetId: metadata.assetId,
          symbol: position.symbol,
          exchange: metadata.exchange,
          assetClass: metadata.assetClass,
          side: short ? PositionSide.Short : PositionSide.Long,
          quantityAtoms: position.quantityAtoms,
          costBasisMicros: position.costBasisMicros,
          averageEntryPriceMicros: (
            (BigInt(position.costBasisMicros) * 1_000_000_000n) /
            BigInt(position.quantityAtoms)
          ).toString(),
          marketPriceMicros: price.toString(),
          marketValueMicros: value.toString(),
          unrealizedPnlMicros: (value - BigInt(position.costBasisMicros)).toString(),
          observedAt,
        } satisfies Position
        return {
          position: positionValue,
          mark: {
            symbol: position.symbol,
            priceMicros: price.toString(),
            eventAt: quote.value.eventAt,
            availableAtMs: quote.availableAtMs,
            ageNanos: (
              BigInt(Date.parse(observedAt)) * 1_000_000n -
              intradayInstantNanos(quote.value.eventAt)
            ).toString(),
            staleForExecution: !quoteUsable(quote, position.symbol, Date.parse(observedAt)),
            bidLiquidityAvailable: Number.isFinite(quote.value.bidSize) && quote.value.bidSize > 0,
            ...(short
              ? { coverLiquidityAvailable: Number.isFinite(quote.value.askSize) && quote.value.askSize > 0 }
              : {}),
            topic: quote.value.sourceTopic,
            partition: quote.value.sourcePartition,
            offset: quote.value.sourceOffset,
            recordHash: quote.recordHash,
          },
        }
      }),
    )
    return {
      positions: marked.map(({ position }) => position),
      observedAt,
      valuation: {
        model: marked.some(({ position }) => position.side === PositionSide.Short)
          ? 'last-observed-executable-side'
          : 'last-observed-bid',
        observedAt,
        marks: marked.map(({ mark }) => mark),
      } satisfies ReplayValuationEvidence,
    }
  })

  const synchronizeReferenceEquities = Effect.gen(function* () {
    const observedAt = yield* now
    let current = yield* readState
    for (const session of referenceSessions) {
      if (
        Date.parse(session.closeAt) < startedAtMs ||
        session.closeAt > observedAt ||
        current.sessionCloses.some((close) => close.sessionDate === session.date)
      )
        continue
      const closing = yield* closingEquity(current, session.closeAt)
      const close = { sessionDate: session.date, ...closing }
      yield* updateCommittedState(observedAt, (value) =>
        value.sessionCloses.some((prior) => prior.sessionDate === session.date)
          ? value
          : { ...value, sessionCloses: [...value.sessionCloses, close] },
      )
      current = yield* readState
      const retained = current.sessionCloses.find((prior) => prior.sessionDate === session.date)
      if (retained?.equityMicros !== close.equityMicros || retained.valuationQualified !== close.valuationQualified)
        return yield* new ReplayBrokerFailure({ message: 'Broker reference equity changed after it was recorded' })
    }
  })

  const valuationAt = (input: string) =>
    Effect.gen(function* () {
      const at = yield* Effect.fromResult(Schema.decodeUnknownResult(UtcInstantSchema, strictParseOptions)(input))
      if (Date.parse(at) > (yield* Clock.currentTimeMillis))
        return yield* new ReplayBrokerFailure({
          message: 'Valuation cannot be captured before its requested boundary',
        })
      const current = yield* readState
      if (current.orders.some((record) => record.deliveryFailure !== undefined))
        return yield* new ReplayBrokerFailure({ message: 'Cannot value simulation after a broker delivery failure' })
      const closing = yield* closingEquity(current, at)
      yield* synchronizeReferenceEquities
      const openOrderCount = current.orders.filter(
        ({ order }) => order.submittedAt <= at && (isOpenOrder(order) || order.updatedAt > at),
      ).length
      const referenceValuationQualified = (yield* readState).sessionCloses.every(
        (close) =>
          close.valuationQualified ||
          !referenceSessions.some((session) => session.date === close.sessionDate && session.closeAt <= at),
      )
      return {
        at,
        ...closing,
        valuationQualified: closing.valuationQualified && referenceValuationQualified,
        openOrderCount,
      }
    })

  return {
    closingEquity,
    verifyRestoredCheckpoint,
    markedPositions,
    synchronizeReferenceEquities,
    valuationAt,
  }
}

export type BrokerValuationOps = ReturnType<typeof makeBrokerValuationOps>
