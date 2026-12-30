import { Cause, Chunk, Clock, Effect, Exit, Fiber, Ref, Result, SynchronizedRef } from 'effect'

import type { BrokerReadShape } from '../../broker/alpaca/model'
import { decimalToMicrosResult } from '../../broker/alpaca/normalizers'
import { contractOrderStatusToAlpaca } from '../../broker/alpaca/wire-adapters'
import {
  classifyCancelResponse,
  orderRequestRequiresFractionalTrading,
  prepareCancel,
  prepareSubmit,
} from '../../broker/alpaca-mutations/decisions'
import {
  BrokerMutationError,
  MutationFailure,
  MutationOperation,
  causeSummary,
  type BrokerMutationShape,
} from '../../broker/alpaca-mutations/model'
import { MutationOutcome, OrderStatus, type Intent } from '../../execution/contracts'
import { instrumentMarket, MarketKind } from '../../instruments'
import { newYorkDateFromEpochMillis } from '../../time'
import { applyReplayReplacement, replayPatchFailure } from '../be30-broker'
import { replayQuoteRejection } from '../broker-execution-evidence'
import { buildPendingSubmitOrders, reconcileProtectionGroups } from './protection-groups'
import type { BrokerSettlementOps } from './settlement'
import {
  ReplayBrokerFailure,
  isOpenOrder,
  isWorkingOrder,
  mutationFailure,
  publicOrder,
  simulatedReplayBrokerOrderId,
  type ReplayBrokerEnv,
} from './types'

export const makeBrokerMutationPort = (
  env: ReplayBrokerEnv,
  read: BrokerReadShape,
  settlementOps: BrokerSettlementOps,
) => {
  const {
    config,
    accountId,
    quoteProtocol,
    quoteAt,
    asset,
    brokerScope,
    state,
    now,
    evidence,
    readState,
    retainState,
    updateCommittedState,
  } = env
  const { settleOrderAndChildren } = settlementOps

  const recordRouting = <A extends { readonly evidence: { readonly observedAt: string } }>(
    operation: MutationOperation,
    request: (mark: (at: string) => Effect.Effect<void>) => Effect.Effect<A, BrokerMutationError | ReplayBrokerFailure>,
  ) =>
    Effect.gen(function* () {
      const startedAt = yield* now
      const dispatched = yield* Ref.make<string | null>(null)
      const mark = (at: string) => Ref.set(dispatched, at)
      const result = yield* request(mark).pipe(Effect.result)
      const completedAt = yield* now
      const routing = { startedAt, requestDispatchedAt: yield* Ref.get(dispatched), completedAt }
      if (Result.isFailure(result)) {
        const error = result.failure
        if (!(error instanceof BrokerMutationError)) return yield* error
        return yield* new BrokerMutationError({
          failure: error.failure,
          outcome: error.outcome,
          message: error.message,
          operation,
          ...(error.requestHash === undefined ? {} : { requestHash: error.requestHash }),
          ...(error.brokerOrderId === undefined ? {} : { brokerOrderId: error.brokerOrderId }),
          ...(error.brokerCode === undefined ? {} : { brokerCode: error.brokerCode }),
          ...(error.denialReason === undefined ? {} : { denialReason: error.denialReason }),
          ...(error.cause === undefined ? {} : { cause: error.cause }),
          evidence: { ...error.evidence, observedAt: completedAt, routing },
        })
      }
      return { ...result.success, evidence: { ...result.success.evidence, observedAt: completedAt, routing } }
    }).pipe(
      Effect.mapError((cause) =>
        cause instanceof BrokerMutationError
          ? cause
          : new BrokerMutationError({
              operation,
              failure: MutationFailure.Unknown,
              outcome: MutationOutcome.Unknown,
              message: 'Simulated mutation routing clock failed; reconcile before retrying',
              cause: causeSummary(cause),
            }),
      ),
    )

  const replaceStopOrder: NonNullable<BrokerMutationShape['replaceStopOrder']> = (input) =>
    Effect.gen(function* () {
      const submittedAt = yield* config.submissionTime ?? now
      if (input.be30 === undefined) return yield* replayPatchFailure('Replay stop replacement requires a BE30 command')
      const brokerOrderId = yield* Effect.fromResult(
        simulatedReplayBrokerOrderId(config.runId, input.be30.replacementClientOrderId),
      )
      const arrivalMs = Date.parse(submittedAt) + config.assumptions.latencyMs
      if (config.advanceToArrival === undefined) yield* Effect.sleep(config.assumptions.latencyMs)
      else yield* config.advanceToArrival(arrivalMs)
      const arrivedAt = yield* now
      if (Date.parse(arrivedAt) !== arrivalMs)
        return yield* replayPatchFailure('Replay stop arrived off its routing clock')
      yield* readState
      return yield* SynchronizedRef.modifyEffect(state, (current) =>
        Effect.gen(function* () {
          const { next, request, priorStop, replacementStop, takeProfitLeg, lineage } = yield* Effect.fromResult(
            applyReplayReplacement(current, input, brokerOrderId, submittedAt, arrivedAt),
          )
          const prior = publicOrder(priorStop, arrivedAt)
          const replacement = publicOrder(replacementStop, arrivedAt)
          const receipt = {
            request,
            lineage,
            priorStop: prior,
            replacementStop: replacement,
            takeProfitLeg: publicOrder(takeProfitLeg, arrivedAt),
            patchEvidence: (yield* evidence(replacement, arrivedAt)).evidence,
            priorReadbackEvidence: (yield* evidence(prior, arrivedAt)).evidence,
          }
          yield* retainState(next, arrivedAt)
          return [receipt, next] as const
        }),
      )
    }).pipe(
      Effect.mapError((cause) =>
        replayPatchFailure(
          typeof cause === 'string'
            ? cause
            : 'message' in cause
              ? cause.message
              : 'Replay stop replacement hash failed',
        ),
      ),
    )

  const mutation: BrokerMutationShape = {
    ...(config.protocol.stopReplacement === 'BE30' ? { replaceStopOrder } : {}),
    submit: (intent: Intent) =>
      recordRouting(MutationOperation.Submit, (mark) =>
        Effect.gen(function* () {
          yield* readState
          const prepared = yield* Effect.fromResult(prepareSubmit(intent, accountId))
          const request = prepared.request
          if (!config.fractionalTrading && orderRequestRequiresFractionalTrading(request))
            return yield* mutationFailure(
              MutationOperation.Submit,
              'Replay account configuration disables fractional trading',
            )
          const observedAt = yield* config.submissionTime ?? now
          yield* mark(observedAt)
          const metadata = asset(intent.symbol)
          if (metadata === undefined || !metadata.tradable)
            return yield* mutationFailure(MutationOperation.Submit, 'Captured asset is not tradable')
          if (
            intent.protection?._tag === 'EquityShortBracket' &&
            (config.shortingEnabled !== true ||
              metadata.equityShort?.marginable !== true ||
              metadata.equityShort?.shortable !== true ||
              metadata.equityShort?.easyToBorrow !== true)
          )
            return yield* mutationFailure(
              MutationOperation.Submit,
              'Replay native short requires explicit account and captured borrow assumptions',
            )
          const limit = yield* Effect.fromResult(decimalToMicrosResult(request.limit_price, false, 'limit price'))
          const brokerOrderId = yield* Effect.fromResult(
            simulatedReplayBrokerOrderId(config.runId, intent.clientOrderId),
          )
          const { pending, children } = yield* Effect.fromResult(
            buildPendingSubmitOrders({
              runId: config.runId,
              accountId,
              intent,
              prepared,
              metadata,
              limit,
              brokerOrderId,
              observedAt,
            }),
          )
          const existing = yield* SynchronizedRef.modify(state, (current) => {
            const previous = current.orders.find((entry) => entry.order.clientOrderId === intent.clientOrderId)
            return [
              previous,
              previous === undefined
                ? {
                    ...current,
                    orders: [
                      ...current.orders,
                      { requestHash: prepared.requestHash, order: pending, executions: Chunk.empty() },
                      ...children,
                    ],
                  }
                : current,
            ] as const
          })
          if (existing !== undefined && existing.requestHash !== prepared.requestHash)
            return yield* mutationFailure(
              MutationOperation.Submit,
              'Client order ID conflicts with a different replay request',
            )
          if (existing === undefined) {
            const delivery = yield* Effect.gen(function* () {
              const submittedAtMs = Date.parse(observedAt)
              const sessionDate = newYorkDateFromEpochMillis(submittedAtMs)
              const calendar = yield* read.marketCalendar({ start: sessionDate, end: sessionDate })
              const session = calendar.value.providerSessions.find((value) => value.date === sessionDate)
              const continuous = instrumentMarket(intent.symbol) === MarketKind.Crypto
              const closeMs = continuous
                ? Number.POSITIVE_INFINITY
                : session === undefined
                  ? submittedAtMs
                  : Date.parse(request.extended_hours ? session.sessionCloseAt : session.regularCloseAt)
              // A regular-session IOC still in transit expires at the close. It cannot fill after the session.
              const expectedArrivalMs = Math.max(
                submittedAtMs,
                Math.min(submittedAtMs + config.assumptions.latencyMs, closeMs),
              )
              if (config.advanceToArrival === undefined) yield* Effect.sleep(expectedArrivalMs - submittedAtMs)
              else {
                yield* config.advanceToArrival(expectedArrivalMs)
                if ((yield* Clock.currentTimeMillis) !== expectedArrivalMs)
                  return yield* new ReplayBrokerFailure({
                    message: 'Historical arrival scheduler did not reach the exact broker delivery time',
                  })
              }
              const arrivedAtMs = yield* Clock.currentTimeMillis
              const arrivedAt = yield* now
              const sessionOpen =
                continuous ||
                (session !== undefined &&
                  submittedAtMs >= Date.parse(request.extended_hours ? session.sessionOpenAt : session.regularOpenAt) &&
                  arrivedAtMs < closeMs)
              const quote = sessionOpen ? yield* quoteAt(intent.symbol, arrivedAtMs, null) : undefined
              const unavailableReason = sessionOpen
                ? replayQuoteRejection(quote, intent.symbol, arrivedAtMs, quoteProtocol(intent.symbol))
                : 'outside-regular-session'
              yield* settleOrderAndChildren(brokerOrderId, arrivedAt, quote, unavailableReason, true)
            }).pipe(
              Effect.onExit((exit) =>
                Exit.isSuccess(exit)
                  ? Effect.void
                  : Effect.gen(function* () {
                      const failedAt = yield* now
                      yield* updateCommittedState(failedAt, (current) => ({
                        ...current,
                        orders: reconcileProtectionGroups(
                          current.orders.map((entry) =>
                            entry.order.brokerOrderId === brokerOrderId && isOpenOrder(entry.order)
                              ? {
                                  ...entry,
                                  deliveryFailure: causeSummary(Cause.squash(exit.cause)),
                                  order: {
                                    ...entry.order,
                                    status: contractOrderStatusToAlpaca(OrderStatus.Canceled),
                                    canceledAt: failedAt,
                                    updatedAt: failedAt,
                                    observedAt: failedAt,
                                  },
                                }
                              : entry,
                          ),
                          failedAt,
                        ),
                      }))
                    }),
              ),
              Effect.forkIn(brokerScope, { startImmediately: true }),
            )
            yield* Fiber.join(delivery)
          }
          const receipt = yield* read.orderById(brokerOrderId)
          return { requestHash: prepared.requestHash, order: receipt.value, evidence: receipt.evidence }
        }).pipe(
          Effect.mapError((cause) =>
            cause instanceof BrokerMutationError
              ? cause
              : new BrokerMutationError({
                  operation: MutationOperation.Submit,
                  failure: MutationFailure.Unknown,
                  outcome: MutationOutcome.Unknown,
                  message: 'Simulated broker submit failed; recover through order lookup',
                  cause: causeSummary(cause),
                }),
          ),
        ),
      ),
    cancel: (brokerOrderId) =>
      recordRouting(MutationOperation.Cancel, (mark) =>
        Effect.gen(function* () {
          const prepared = yield* Effect.fromResult(prepareCancel(brokerOrderId))
          const observedAt = yield* now
          yield* read.orderById(brokerOrderId)
          yield* mark(yield* now)
          const target = (yield* readState).orders.find((entry) => entry.order.brokerOrderId === brokerOrderId)?.order
          const groupId = target?.parentBrokerOrderId ?? brokerOrderId
          yield* updateCommittedState(observedAt, (current) => ({
            ...current,
            orders: current.orders.map((entry) =>
              (entry.order.brokerOrderId === groupId || entry.order.parentBrokerOrderId === groupId) &&
              isWorkingOrder(entry.order)
                ? {
                    ...entry,
                    order: {
                      ...entry.order,
                      observedAt,
                      updatedAt: observedAt,
                      canceledAt: observedAt,
                      status: contractOrderStatusToAlpaca(OrderStatus.Canceled),
                    },
                  }
                : entry,
            ),
          }))
          return yield* Effect.fromResult(
            classifyCancelResponse({
              ...prepared,
              status: 204,
              requestId: `replay-cancel-${prepared.requestHash}`,
              observedAt,
            }),
          )
        }).pipe(
          Effect.mapError((cause) =>
            cause instanceof BrokerMutationError
              ? cause
              : mutationFailure(MutationOperation.Cancel, 'Simulated cancel failed'),
          ),
        ),
      ),
    orderById: read.orderById,
    orderByClientId: read.orderByClientId,
  }

  return mutation
}
