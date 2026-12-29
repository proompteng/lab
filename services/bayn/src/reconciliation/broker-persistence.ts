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
import {
  canonicalizeSessionClosedRoundTrips,
  deriveSessionClosedRoundTrips,
  extractCanonicalSessionCarryFills,
  extractCanonicalSessionFills,
} from '../jev/session-reentry-policy'
import { deriveSessionStoppedSides } from '../jev/session-stop-cooldown'
import { compareIntradayInstants } from '../market-data/intraday/time'
import { intradayExecutionModel } from '../strategy/intraday-market'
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
    // Preparation always retains and verifies precision in this transaction. Only a fill
    // that could post to TigerBeetle needs the binding checked earlier, before posting.
    if (incompleteFills.length > 0) {
      yield* store.reconciliation.retainCashReporting({
        account: normalized.account.account,
        accountEventId: accountReceipt.eventId,
        cashReportingQuantumMicros: normalized.cashReportingQuantumMicros,
      })
      yield* Effect.forEach(incompleteFills, store.accounting.account, { discard: true })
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
  const durableIds = new Set(persisted.reentryFills.map((fill) => fill.fillId))
  const missing = snapshot.fills.some(
    (fill) => fill.accountId === snapshot.account.accountId && !durableIds.has(fill.fillId),
  )
  const extractedFills = missing
    ? Result.fail({ _tag: 'SessionReentryError' as const, message: 'Missing reconciled fill evidence' })
    : extractCanonicalSessionFills({
        fills: persisted.reentryFills,
        sessionDate,
        accountId: snapshot.account.accountId,
        asOf: snapshot.reconciledAt,
        asOfInclusive: true,
      })
  const sessionStoppedSides = deriveSessionStoppedSides({
    orders: snapshot.orders,
    fills: Result.isSuccess(extractedFills) ? extractedFills.success : [],
    sessionDate,
    ...(persisted.protectiveStopIntentIds !== undefined && persisted.protectiveStopIntentIds.length > 0
      ? { protectiveStopIntentIds: persisted.protectiveStopIntentIds }
      : {}),
  })
  const extractedCarryFills = extractCanonicalSessionCarryFills({
    fills: persisted.reentryFills,
    sessionDate,
    accountId: snapshot.account.accountId,
    asOf: snapshot.reconciledAt,
    asOfInclusive: true,
  })
  const verifiedClosedRoundTripsResult = Result.isFailure(extractedFills)
    ? Result.fail(extractedFills.failure)
    : Result.isFailure(extractedCarryFills)
      ? Result.fail(extractedCarryFills.failure)
      : deriveSessionClosedRoundTrips({
          fills: extractedFills.success,
          priorSessionFills: extractedCarryFills.success,
          sessionEquityFees: persisted.equityFees,
          expectedPositions: snapshot.positions,
          requireCompletePositionCoverage: true,
          brokerOrders: snapshot.orders,
          sessionDate,
          accountId: snapshot.account.accountId,
          asOf: snapshot.reconciledAt,
          asOfInclusive: true,
          feeModel: intradayExecutionModel,
        }).pipe(Result.map(canonicalizeSessionClosedRoundTrips))
  const strictClosedRoundTripsResult = Result.map(verifiedClosedRoundTripsResult, (trips) =>
    trips.filter(
      (trip) => trip.closedAt === undefined || compareIntradayInstants(trip.closedAt, snapshot.reconciledAt) < 0,
    ),
  )
  return {
    report,
    brokerState: {
      account: snapshot.account,
      positions: snapshot.positions,
      positionsObservedAt: snapshot.positionsObservedAt,
      orders: snapshot.orders,
      ordersObservedAt: snapshot.ordersObservedAt,
      accountingHash: persisted.accountingHash,
      reconciliation: persisted.reconciliation,
      unknownOrderCount: snapshot.orders.filter((order) => order.intentId === undefined).length,
    },
    riskContext: persisted.riskContext,
    protectionGroups,
    ...(persisted.equityFees.length > 0 ? { sessionEquityFees: persisted.equityFees } : {}),
    ...(sessionStoppedSides.length > 0 ? { sessionStoppedSides } : {}),
    ...(Result.isSuccess(strictClosedRoundTripsResult)
      ? strictClosedRoundTripsResult.success.length > 0
        ? { sessionClosedRoundTrips: strictClosedRoundTripsResult.success }
        : {}
      : { sessionClosedRoundTripsError: strictClosedRoundTripsResult.failure }),
    ...(Result.isSuccess(extractedFills) ? { sessionFills: extractedFills.success } : {}),
    ...(Result.isSuccess(extractedCarryFills) && extractedCarryFills.success.length > 0
      ? { sessionCarryFills: extractedCarryFills.success }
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
