import { Chunk, Result } from 'effect'

import { ReplaceOrderError, ReplaceOrderErrorKind } from '../broker/alpaca/client'
import {
  alpacaOrderStatusToContract,
  alpacaOrderTypeToContract,
  contractOrderStatusToAlpaca,
} from '../broker/alpaca/wire-adapters'
import {
  buildAtomicStopReplaceRequest,
  StopReplaceHttpRecoveryAction,
  verifyReplacedStopLineage,
} from '../broker/alpaca/replace-order'
import type { BrokerMutationShape } from '../broker/alpaca-mutations/model'
import { reconcileBe30 } from '../execution/be30-reconciliation'
import { isBracketProtection, isStopProtection, OrderStatus, OrderType } from '../execution/contracts'
import type { ReplayBrokerOrder, ReplayBrokerPassState, ReplayOrder } from './broker'

type StopPatch = Parameters<NonNullable<BrokerMutationShape['replaceStopOrder']>>[0]

export const replayPatchFailure = (message: string) =>
  new ReplaceOrderError({
    kind: ReplaceOrderErrorKind.FatalContract,
    recoveryAction: StopReplaceHttpRecoveryAction.FatalContract,
    message,
    retryable: false,
    sentToBroker: false,
  })

type Child = Pick<ReplayBrokerOrder, 'be30' | 'order' | 'requestHash'>

export const verifyReplayReplacement = (parent: ReplayOrder, children: readonly Child[]) =>
  Result.gen(function* () {
    const protection = parent.nativeProtection
    const prior = children.find((row) => alpacaOrderStatusToContract(row.order.status) === OrderStatus.Replaced)?.order
    const amended = children.find((row) => row.be30 !== undefined)
    if (
      protection === undefined ||
      isStopProtection(protection) ||
      prior === undefined ||
      amended?.be30 === undefined ||
      children.length !== (isBracketProtection(protection) ? 3 : 2) ||
      prior.firstArrivedAt === undefined ||
      prior.stopTriggeredAt !== undefined ||
      prior.replacedAt !== prior.updatedAt ||
      prior.replacedAt !== amended.order.firstArrivedAt ||
      prior.replacedBy !== amended.order.brokerOrderId ||
      amended.order.replaces !== prior.brokerOrderId ||
      amended.requestHash !== amended.be30.requestHash ||
      amended.order.submittedAt >= amended.be30.validUntil
    )
      return yield* Result.fail('Replay replacement differs from the original protection')
    const legs = children.map((row) => row.order).filter((order) => order !== prior)
    const linked = yield* reconcileBe30(
      { ...parent, legs },
      { symbol: parent.symbol, quantityAtoms: parent.quantityAtoms, protection },
      amended.be30,
      [{ value: prior }],
    )
    if (
      linked === undefined ||
      amended.order.submittedAt < linked.snapshot.asOf ||
      (isBracketProtection(protection) &&
        (parent.filledAveragePriceMicros !== linked.snapshot.entry.priceMicros.toString() ||
          parent.filledAt !== linked.snapshot.entry.filledAt))
    )
      return yield* Result.fail('Replay stop does not match the filled entry and causal command')
    return linked
  })

// Keep the original stop executable during routing. Change both links in the same broker-state
// transition and prove the new price and untouched sibling against the recorded command.
export const applyReplayReplacement = (
  state: ReplayBrokerPassState,
  input: StopPatch,
  brokerOrderId: string,
  submittedAt: string,
  arrivedAt: string,
) =>
  Result.gen(function* () {
    const command = input.be30
    const request = yield* buildAtomicStopReplaceRequest(input.request)
    const parent = state.orders.find((row) => row.order.brokerOrderId === input.parentBrokerOrderId)?.order
    const previous = state.orders.find((row) => row.order.brokerOrderId === request.brokerOrderId)
    const profit = state.orders.find((row) => row.order.brokerOrderId === command?.profitBrokerOrderId)?.order
    if (
      command === undefined ||
      parent === undefined ||
      previous === undefined ||
      profit === undefined ||
      request.requestHash !== command.requestHash ||
      input.priorTakeProfitLeg === undefined ||
      alpacaOrderTypeToContract(previous.order.orderType) !== OrderType.StopLimit ||
      previous.order.stopTriggeredAt !== undefined ||
      alpacaOrderStatusToContract(previous.order.status) !== OrderStatus.New ||
      previous.order.filledQuantityAtoms !== '0' ||
      alpacaOrderStatusToContract(profit.status) !== OrderStatus.New ||
      profit.filledQuantityAtoms !== '0' ||
      state.orders.some(
        (row) => row.order.clientOrderId === request.clientOrderId || row.order.brokerOrderId === brokerOrderId,
      )
    )
      return yield* Result.fail('Replay protection is no longer replaceable')
    const timestamps = { observedAt: arrivedAt, updatedAt: arrivedAt }
    const priorStop = {
      ...previous.order,
      ...timestamps,
      status: contractOrderStatusToAlpaca(OrderStatus.Replaced),
      replacedAt: arrivedAt,
      replacedBy: brokerOrderId,
    }
    const replacementStop = {
      ...previous.order,
      ...timestamps,
      createdAt: submittedAt,
      submittedAt,
      firstArrivedAt: arrivedAt,
      brokerOrderId,
      clientOrderId: request.clientOrderId,
      replaces: priorStop.brokerOrderId,
      stopPriceMicros: String(request.stopPriceMicros),
      limitPriceMicros: String(request.stopLimitPriceMicros),
    }
    const orders = [
      ...state.orders.map((row) => (row === previous ? { ...row, order: priorStop } : row)),
      { order: replacementStop, requestHash: request.requestHash, executions: Chunk.empty(), be30: command },
    ]
    yield* verifyReplayReplacement(
      parent,
      orders.filter((row) => row.order.parentBrokerOrderId === parent.brokerOrderId),
    )
    const lineage = yield* verifyReplacedStopLineage({
      request,
      priorStop,
      replacementStop,
      takeProfitLeg: profit,
      priorTakeProfitLeg: input.priorTakeProfitLeg,
      ...(input.expectedQuantityAtoms === undefined ? {} : { expectedQuantityAtoms: input.expectedQuantityAtoms }),
    })
    return { next: { ...state, orders }, request, priorStop, replacementStop, takeProfitLeg: profit, lineage }
  })
