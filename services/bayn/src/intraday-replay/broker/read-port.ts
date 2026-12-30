import { Clock, Effect, Ref, Schema, SynchronizedRef } from 'effect'

import { BrokerReadError, BrokerReadErrorKind } from '../../broker/alpaca/failures'
import {
  MarketCalendarQueryBase,
  PositionSide,
  type Account,
  type BrokerReadShape,
  type BrokerReconciliationCut,
  type Order,
} from '../../broker/alpaca/model'
import { normalizeAccountConfigurationResult, normalizeMarketCalendarResult } from '../../broker/alpaca/normalizers'
import {
  alpacaOrderSideToContract,
  alpacaOrderStatusToContract,
  contractAccountStatusToAlpaca,
} from '../../broker/alpaca/wire-adapters'
import { compareCodePoint } from '../../compare'
import { AccountStatus, OrderSide, OrderStatus, isOcoProtection, isStopProtection } from '../../execution/contracts'
import { quantityScale } from '../../quantity'
import { strictParseOptions } from '../../schemas'
import { readStableBrokerSnapshot } from '../../reconciliation/broker-history'
import { newYorkDateFromEpochMillis } from '../../time'
import {
  ReplayBrokerFailure,
  groupOrder,
  groupOrders,
  isOpenOrder,
  isWorkingOrder,
  publicOrder,
  readFailure,
  type ReplayBrokerEnv,
  type ReplayBrokerPassState,
} from './types'
import type { BrokerValuationOps } from './valuation'

// Only opening roots reserve funds. Held and activated children, OCO roots, stops and covers are exits.
const openingOrderReserve = (current: ReplayBrokerPassState): bigint => {
  let reserve = 0n
  for (const { order } of current.orders) {
    if (order.parentBrokerOrderId !== undefined || !isOpenOrder(order)) continue
    if (isStopProtection(order.nativeProtection) || isOcoProtection(order.nativeProtection)) continue
    const short = order.nativeProtection?._tag === 'EquityShortBracket'
    if (
      !short &&
      (alpacaOrderSideToContract(order.side) !== OrderSide.Buy ||
        current.ledger.positions.some(
          (position) => position.symbol === order.symbol && BigInt(position.quantityAtoms) < 0n,
        ))
    )
      continue
    const remaining = BigInt(order.quantityAtoms) - BigInt(order.filledQuantityAtoms)
    const notional = (remaining * BigInt(order.limitPriceMicros) + quantityScale - 1n) / quantityScale
    reserve += short ? (notional * 3n + 1n) / 2n : notional
  }
  return reserve
}

export const makeBrokerReadPort = (env: ReplayBrokerEnv, valuationOps: BrokerValuationOps) => {
  const {
    config,
    accountId,
    startedAtMs,
    cryptoEnabled,
    asset,
    referenceSessions,
    state,
    retentionFailure,
    now,
    evidence,
    readState,
  } = env
  const { markedPositions, synchronizeReferenceEquities } = valuationOps

  const readOrder = (find: (order: Order) => boolean, operation: 'order-by-id' | 'order-by-client-id') =>
    Effect.gen(function* () {
      const current = yield* readState
      const found = current.orders.find((entry) => find(entry.order))
      if (found === undefined)
        return yield* new BrokerReadError({
          operation,
          kind: BrokerReadErrorKind.NotFound,
          message: 'Simulated order not found',
          retryable: false,
          status: 404,
        })
      const observedAt = yield* now
      return yield* evidence(groupOrder(found.order, current.orders, observedAt), observedAt)
    }).pipe(
      Effect.mapError((cause) =>
        cause instanceof BrokerReadError ? cause : readFailure(operation, 'Replay order read failed', cause),
      ),
    )

  const read: BrokerReadShape = {
    account: Effect.gen(function* () {
      yield* synchronizeReferenceEquities
      const current = yield* readState
      const { positions, observedAt } = yield* markedPositions
      const date = newYorkDateFromEpochMillis(Date.parse(observedAt))
      const previousSession = referenceSessions
        .filter((session) => session.date < date && Date.parse(session.closeAt) >= startedAtMs)
        .toSorted((a, b) => compareCodePoint(a.date, b.date))
        .at(-1)
      const previousClose = current.sessionCloses.find((session) => session.sessionDate === previousSession?.date)
      if (previousSession !== undefined && previousClose === undefined)
        return yield* new ReplayBrokerFailure({ message: `Missing prior session equity for ${previousSession.date}` })
      const shortReserve = positions
        .filter((position) => position.side === PositionSide.Short)
        .reduce(
          (sum, position) =>
            sum - BigInt(position.costBasisMicros) + (-BigInt(position.marketValueMicros) * 3n + 1n) / 2n,
          0n,
        )
      const available = BigInt(current.ledger.cashMicros) - shortReserve - openingOrderReserve(current)
      const buyingPowerMicros = (available > 0n ? available : 0n).toString()
      const equity =
        BigInt(current.ledger.cashMicros) +
        positions.reduce((total, position) => total + BigInt(position.marketValueMicros), 0n)
      return yield* evidence(
        {
          cryptoStatus: cryptoEnabled ? 'ACTIVE' : null,
          cryptoFeeTier: null,
          cashReportingQuantumMicros: '1' as const,
          nonMarginableBuyingPowerMicros: cryptoEnabled ? buyingPowerMicros : null,
          id: accountId,
          status: contractAccountStatusToAlpaca(AccountStatus.Active),
          currency: 'USD',
          cashMicros: current.ledger.cashMicros,
          equityMicros: equity.toString(),
          lastEquityMicros: previousClose?.equityMicros ?? current.ledger.openingCashMicros,
          buyingPowerMicros,
          ...(config.shortingEnabled === undefined ? {} : { shortingEnabled: config.shortingEnabled }),
          accountBlocked: false,
          tradingBlocked: false,
          tradeSuspendedByUser: false,
          observedAt,
        } satisfies Account,
        observedAt,
      )
    }).pipe(Effect.mapError((cause) => readFailure('account', 'Replay account read failed', cause))),
    positions: Effect.gen(function* () {
      const { positions, observedAt } = yield* markedPositions
      return yield* evidence(positions, observedAt)
    }).pipe(Effect.mapError((cause) => readFailure('positions', 'Replay positions read failed', cause))),
    accountConfiguration: Effect.gen(function* () {
      const observedAt = yield* now
      return yield* evidence(
        yield* Effect.fromResult(
          normalizeAccountConfigurationResult(
            {
              fractional_trading: config.fractionalTrading,
              ...(config.shortingEnabled === undefined ? {} : { no_shorting: !config.shortingEnabled }),
            },
            observedAt,
          ),
        ),
        observedAt,
      )
    }).pipe(
      Effect.mapError((cause) => readFailure('account-configuration', 'Replay account configuration failed', cause)),
    ),
    assetBySymbol: (symbol) =>
      Effect.gen(function* () {
        const found = asset(symbol)
        if (found === undefined) return yield* readFailure('asset-by-symbol', `Missing captured asset ${symbol}`)
        const observedAt = yield* now
        return yield* evidence({ ...found, observedAt }, observedAt)
      }).pipe(Effect.mapError((cause) => readFailure('asset-by-symbol', 'Replay asset read failed', cause))),
    marketCalendar: (query) =>
      Effect.gen(function* () {
        const request = yield* Effect.fromResult(
          Schema.decodeUnknownResult(MarketCalendarQueryBase, strictParseOptions)(query),
        )
        const calendar = yield* Effect.fromResult(
          normalizeMarketCalendarResult(
            config.calendar.filter((entry) => entry.date >= request.start && entry.date <= request.end),
            request,
          ),
        )
        return yield* evidence(calendar, yield* now)
      }).pipe(Effect.mapError((cause) => readFailure('market-calendar', 'Replay calendar read failed', cause))),
    orderById: (id) => readOrder((order) => order.brokerOrderId === id, 'order-by-id'),
    orderByClientId: (id) => readOrder((order) => order.clientOrderId === id, 'order-by-client-id'),
    orders: (query) =>
      Effect.gen(function* () {
        const current = yield* readState
        const observedAt = yield* now
        const orders = current.orders
          .map((entry) => entry.order)
          .filter(
            (order) =>
              (query?.status === 'open'
                ? isWorkingOrder(order)
                : (order.parentBrokerOrderId === undefined ||
                    alpacaOrderStatusToContract(order.status) === OrderStatus.Replaced) &&
                  (query?.status !== 'closed' || !isWorkingOrder(order))) &&
              (query?.symbols === undefined || query.symbols.includes(order.symbol)) &&
              (query?.side === undefined || query.side === order.side) &&
              (query?.after === undefined || order.createdAt > query.after) &&
              (query?.until === undefined || order.createdAt < query.until),
          )
          .toSorted((a, b) => (query?.direction === 'asc' ? 1 : -1) * compareCodePoint(a.createdAt, b.createdAt))
        const selected = orders.slice(0, query?.limit ?? 500)
        return yield* evidence(
          query?.status === 'open'
            ? selected.map((order) => publicOrder(order, observedAt))
            : groupOrders(selected, current.orders, observedAt),
          observedAt,
        )
      }).pipe(Effect.mapError((cause) => readFailure('orders', 'Replay orders read failed', cause))),
    fillActivities: (query) =>
      Effect.gen(function* () {
        const current = yield* readState
        const values = current.fills
          .filter(
            (fill) =>
              (query?.date === undefined || fill.transactionTime.slice(0, 10) === query.date) &&
              (query?.after === undefined || fill.transactionTime > query.after) &&
              (query?.until === undefined || fill.transactionTime < query.until),
          )
          .toSorted(
            (a, b) =>
              (query?.direction === 'asc' ? 1 : -1) *
              (compareCodePoint(a.transactionTime, b.transactionTime) || compareCodePoint(a.activityId, b.activityId)),
          )
        const start =
          query?.pageToken === undefined ? 0 : values.findIndex((fill) => fill.activityId === query.pageToken) + 1
        if (query?.pageToken !== undefined && start === 0)
          return yield* readFailure('fill-activities', 'Unknown replay fill page token')
        const items = values.slice(start, start + (query?.pageSize ?? 100))
        const last = items.at(-1)
        return yield* evidence(
          {
            items,
            ...(last !== undefined && start + items.length < values.length ? { nextPageToken: last.activityId } : {}),
          },
          yield* now,
        )
      }).pipe(Effect.mapError((cause) => readFailure('fill-activities', 'Replay fill read failed', cause))),
    feeActivities: (query) =>
      Effect.gen(function* () {
        const current = yield* readState
        const values = current.fees
          .filter((fee) => query?.date === undefined || fee.date === query.date)
          .toSorted(
            (a, b) =>
              (query?.direction === 'asc' ? 1 : -1) *
              (compareCodePoint(a.date, b.date) || compareCodePoint(a.activityId, b.activityId)),
          )
        const start =
          query?.pageToken === undefined ? 0 : values.findIndex((fee) => fee.activityId === query.pageToken) + 1
        if (query?.pageToken !== undefined && start === 0)
          return yield* readFailure('fee-activities', 'Unknown replay fee page token')
        const items = values.slice(start, start + (query?.pageSize ?? 100))
        const last = items.at(-1)
        return yield* evidence(
          {
            items,
            ...(last !== undefined && start + items.length < values.length ? { nextPageToken: last.activityId } : {}),
          },
          yield* now,
        )
      }).pipe(Effect.mapError((cause) => readFailure('fee-activities', 'Replay fee read failed', cause))),
  }

  const advanceToArrival = config.advanceToArrival
  const waitForSnapshotRetry = (milliseconds: number) =>
    advanceToArrival === undefined
      ? Effect.sleep(milliseconds)
      : Clock.currentTimeMillis.pipe(
          Effect.flatMap((at) => advanceToArrival(at + milliseconds)),
          Effect.mapError((cause) => readFailure('preflight', 'Replay snapshot retry could not advance', cause)),
        )
  let reconciliationCut: { readonly id: symbol; readonly brokerState: ReplayBrokerPassState } | undefined
  const reconciliationSnapshot = Effect.gen(function* () {
    const brokerState = yield* SynchronizedRef.get(state)
    const snapshot = yield* readStableBrokerSnapshot(read, now, waitForSnapshotRetry)
    if ((yield* SynchronizedRef.get(state)) !== brokerState) return { snapshot, complete: Effect.void }
    const id = Symbol()
    reconciliationCut = { id, brokerState }
    return { snapshot, cut: id, complete: Effect.void }
  }).pipe(Effect.mapError((cause) => readFailure('preflight', 'Replay broker snapshot failed', cause)))

  const isReconciliationCutCurrent = (cut: BrokerReconciliationCut) =>
    Effect.gen(function* () {
      const observed = reconciliationCut
      if (observed === undefined || cut !== observed.id) return false
      return (
        (yield* Ref.get(retentionFailure)) === undefined && (yield* SynchronizedRef.get(state)) === observed.brokerState
      )
    })

  return {
    read,
    reconciliationSnapshot,
    isReconciliationCutCurrent,
  }
}
