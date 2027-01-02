import { Effect, Result } from 'effect'

import type { ReconciliationPersistence } from '../db/execution-store/contract'
import type { BrokerSnapshot, ReconciliationReport, ReconciledBrokerSnapshot } from '../db/reconciliation'
import {
  compareText,
  type NormalizedBrokerSnapshot,
  type ReconciliationPassResult,
  type ReconciliationError,
  type StableBrokerSnapshot,
  snapshotFailure,
} from './broker-reconciler-model'
import { prepareNormalizedSnapshot } from './broker-normalization'
import { extractSessionReentryFills, resolveCausalSessionReentry } from '../jev/session-reentry-policy'
import { deriveSessionStoppedSides } from '../jev/session-stop-cooldown'
import { compareIntradayInstants } from '../market-data/intraday/time'
import { accountTradingDate } from '../time'

const requireSnapshotTradingDate = (snapshot: BrokerSnapshot, checkedAt: string) => {
  const tradingDate = accountTradingDate(checkedAt)
  return [snapshot.account.observedAt, snapshot.positionsObservedAt, snapshot.valuation.asOf].every(
    (at) => accountTradingDate(at) === tradingDate,
  )
    ? Result.succeed(undefined)
    : Result.fail(snapshotFailure('TradingDayChanged', 'Broker snapshot no longer covers the current trading day'))
}

const ingestBrokerEvents = (store: ReconciliationPersistence, normalized: NormalizedBrokerSnapshot) =>
  Effect.gen(function* () {
    const accountReceipt = yield* store.events.ingest(normalized.account)
    const positionsReceipt = yield* store.events.ingestPositions(normalized.positions)
    const complete = yield* store.events.completeHistory([...normalized.orderEvents, ...normalized.fillEvents])
    yield* Effect.forEach(
      normalized.orderEvents.filter((event) => !complete.has(event.sourceEventId)),
      store.events.ingest,
      { discard: true },
    )
    const incompleteFills = normalized.fillEvents.filter((event) => !complete.has(event.sourceEventId))
    // Retain cash precision before preparing fill transactions. Inside reconciliation,
    // accountMany commits accounting_transactions in TX 1 and defers TigerBeetle posting
    // and receipt recording until after TX 1 releases the writer fence.
    if (incompleteFills.length > 0) {
      yield* store.reconciliation.retainCashReporting({
        account: normalized.account.account,
        accountEventId: accountReceipt.eventId,
        cashReportingQuantumMicros: normalized.cashReportingQuantumMicros,
      })
      yield* store.accounting.accountMany(incompleteFills)
    }
    const valuation = yield* store.valuation.value({
      accountEventId: accountReceipt.eventId,
      positionSnapshotId: positionsReceipt.snapshotId,
    })
    return {
      valuation,
      positionSnapshotId: positionsReceipt.snapshotId,
      accountEventId: accountReceipt.eventId,
      ledgerPostingRequired: incompleteFills.length > 0,
    }
  })

export const buildReconciliationPass = (
  { snapshot, persisted }: ReconciledBrokerSnapshot,
  protectionGroups: NormalizedBrokerSnapshot['protectionGroups'],
): ReconciliationPassResult => {
  const report: ReconciliationReport = {
    reconciliation: persisted.reconciliation,
    metrics: persisted.metrics,
  }
  const sessionDate = accountTradingDate(snapshot.reconciledAt)
  const accountId = snapshot.account.accountId
  const durableIds = new Set(
    persisted.reentryFills.filter((fill) => fill.accountId === accountId).map((fill) => fill.fillId),
  )
  const missing = snapshot.fills.some((fill) => fill.accountId === accountId && !durableIds.has(fill.fillId))
  const extracted = missing
    ? Result.fail({ _tag: 'SessionReentryError' as const, message: 'Missing reconciled fill evidence' })
    : extractSessionReentryFills({
        fills: persisted.reentryFills,
        sessionDate,
        accountId,
        asOf: snapshot.reconciledAt,
        asOfInclusive: true,
      })
  const orders = persisted.brokerOrders ?? snapshot.orders
  // Validate cumulative fills against the full cut before publishing the compact decision state.
  const sessionStoppedSides = deriveSessionStoppedSides({
    orders: snapshot.orders,
    fills: Result.isSuccess(extracted) ? extracted.success.sessionFills : snapshot.fills,
    sessionDate,
    ...(persisted.protectiveStopIntentIds === undefined
      ? {}
      : { protectiveStopIntentIds: persisted.protectiveStopIntentIds }),
  })
  const history = Result.flatMap(extracted, (source) =>
    resolveCausalSessionReentry({
      ...source,
      sessionEquityFees: persisted.equityFees,
      expectedPositions: snapshot.positions,
      requireCompletePositionCoverage: true,
      brokerOrders: snapshot.orders,
      sessionDate,
      accountId,
      cutoffAt: snapshot.reconciledAt,
      cutoffInclusive: true,
    }),
  )
  const closed = Result.isSuccess(history)
    ? history.success.sessionClosedRoundTrips.filter(
        (trip) => trip.closedAt !== undefined && compareIntradayInstants(trip.closedAt, snapshot.reconciledAt) < 0,
      )
    : []
  return {
    report,
    brokerState: {
      account: snapshot.account,
      positions: snapshot.positions,
      positionsObservedAt: snapshot.positionsObservedAt,
      orders,
      ordersObservedAt: snapshot.ordersObservedAt,
      ...(persisted.settledOrderTail === undefined ? {} : { settledOrderTail: persisted.settledOrderTail }),
      accountingHash: persisted.accountingHash,
      reconciliation: persisted.reconciliation,
      unknownOrderCount: orders.filter((order) => order.intentId === undefined).length,
    },
    riskContext: persisted.riskContext,
    protectionGroups,
    ...(persisted.equityFees.length > 0 ? { sessionEquityFees: persisted.equityFees } : {}),
    ...(sessionStoppedSides.length > 0 ? { sessionStoppedSides } : {}),
    ...(Result.isSuccess(extracted) ? extracted.success : {}),
    ...(Result.isFailure(history) ? { sessionClosedRoundTripsError: history.failure } : {}),
    ...(closed.length === 0 ? {} : { sessionClosedRoundTrips: closed }),
    ...(Result.isSuccess(history) && history.success.sessionIncompleteSymbols.length > 0
      ? { sessionIncompleteSymbols: history.success.sessionIncompleteSymbols }
      : {}),
  }
}

const logCompletedPass = (result: ReconciliationPassResult, snapshot: BrokerSnapshot): Effect.Effect<void> =>
  Effect.logInfo('Broker account reconciliation completed').pipe(
    Effect.annotateLogs({
      status: result.report.reconciliation.status,
      reconciliationId: result.report.reconciliation.reconciliationId,
      orderCount: snapshot.orders.length,
      fillCount: snapshot.fills.length,
      discrepancyCount: result.report.metrics.discrepancyCount,
      brokerPollAgeMs: result.report.metrics.brokerPollAgeMs,
      oldestUnknownMutationAgeMs: result.report.metrics.oldestUnknownMutationAgeMs,
      accountingExact: result.report.metrics.accountingExact,
    }),
  )

const writeReconciliation = (
  store: ReconciliationPersistence,
  normalized: NormalizedBrokerSnapshot,
  ordersObservedAt: string,
  now: Effect.Effect<string, ReconciliationError>,
) =>
  Effect.gen(function* () {
    const positions = normalized.positions.positions
      .map((event) => event.position)
      .sort((left, right) => compareText(left.symbol, right.symbol))
    const orders = normalized.orderEvents
      .map((event) => event.order)
      .sort((left, right) => compareText(left.brokerOrderId, right.brokerOrderId))
    const orderOccurredAtById = new Map(
      normalized.orderEvents.map((event) => [event.order.brokerOrderId, event.occurredAt] as const),
    )
    const fills = normalized.fillEvents.map((event) => event.fill)
    const { snapshot, persisted } = yield* store.reconciliation.reconcile(
      normalized.account.accountId,
      Effect.gen(function* () {
        const cut = {
          ...(yield* ingestBrokerEvents(store, normalized)),
          account: normalized.account.account,
          cashReportingQuantumMicros: normalized.cashReportingQuantumMicros,
          positions,
          positionsObservedAt: normalized.positions.observedAt,
          orders,
          orderOccurredAtById,
          ordersObservedAt,
          fills,
          fees: normalized.fees,
          reconciledAt: yield* now,
        }
        yield* Effect.fromResult(requireSnapshotTradingDate(cut, cut.reconciledAt))
        return cut
      }),
    )
    const result = buildReconciliationPass({ snapshot, persisted }, normalized.protectionGroups)
    yield* logCompletedPass(result, snapshot)
    return result
  })

export const persistStableSnapshot = (
  store: ReconciliationPersistence,
  snapshot: StableBrokerSnapshot,
  now: Effect.Effect<string, ReconciliationError>,
) =>
  Effect.gen(function* () {
    const normalized = yield* prepareNormalizedSnapshot(store, snapshot)
    return yield* writeReconciliation(store, normalized, snapshot.history.orders.observedAt, now)
  })
