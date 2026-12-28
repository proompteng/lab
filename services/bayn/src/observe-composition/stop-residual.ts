import { Effect, Option, Result } from 'effect'
import { validateRecovery, cancellationIdentity } from '../execution/coordinator-decisions'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import type { AutonomousCycle } from '../cycle/model'
import type { ExecutionCycleClosure } from '../db/execution-cycle-closure'
import {
  DiscrepancyKind,
  IntentState,
  OrderSide,
  OrderStatus,
  OrderType,
  ReconciliationStatus,
  isOcoProtection,
  type Intent,
  type Order,
} from '../execution/contracts'
import { IntentStore } from '../execution/intents/domain'
import type { ReconciliationPassResult } from '../reconciler'
import { executionDecisionPlannerInput } from '../shadow-decision-contract'
import { TargetPlanStatus } from '../target-planner/index'
import {
  decidePreparedMutationRecovery,
  executionSubmitExpiresAt,
  mutationRecoveryIsDue,
  type PreparedMutationCycleStep,
} from './mutation-decisions'
import {
  readPreparedExecutionIntents,
  validateBoundMutationDocument,
  type MutationIntentInput,
} from './mutation-intent-interpreter'

export const terminalOrder = (status: OrderStatus) =>
  [OrderStatus.Filled, OrderStatus.Canceled, OrderStatus.Expired, OrderStatus.Rejected, OrderStatus.Replaced].includes(
    status,
  )

export const isPartialTarget = (order: Order, ocoParent = false) =>
  order.orderType === OrderType.Limit &&
  (order.parentBrokerOrderId !== undefined || ocoParent) &&
  order.intentId !== undefined &&
  BigInt(order.filledQuantityAtoms) > 0n &&
  BigInt(order.filledQuantityAtoms) < BigInt(order.quantityAtoms ?? '0')

export const freshExitEvidence = (
  state: ReconciliationPassResult['brokerState'],
  orders: readonly Order[],
  now: number,
  maxAgeMs: number,
) =>
  [
    state.account.observedAt,
    state.positionsObservedAt,
    state.ordersObservedAt,
    state.reconciliation.reconciledAt,
    ...state.positions.map((p) => p.observedAt),
    ...orders.map((o) => o.observedAt),
  ].every((at) => {
    const age = now - Date.parse(at)
    return age >= 0 && age < maxAgeMs
  })

const onlyThisMutation = (facts: ReconciliationPassResult, intent: Intent) => {
  const { discrepancies, status } = facts.brokerState.reconciliation
  if (status === ReconciliationStatus.Exact)
    return facts.riskContext.unknownMutationCount === 0 && discrepancies.length === 0
  return (
    status === ReconciliationStatus.Discrepancy &&
    facts.riskContext.unknownMutationCount === 1 &&
    discrepancies.filter((d) => d.kind === DiscrepancyKind.Mutation).length === 1 &&
    discrepancies.every((d) =>
      d.kind === DiscrepancyKind.Mutation
        ? d.identity === intent.intentId
        : d.kind === DiscrepancyKind.Order &&
          (d.identity === intent.clientOrderId + ':presence' || d.identity === intent.clientOrderId + ':lifecycle'),
    )
  )
}

// The old exit is terminal. The only allowed work here is a lookup or cancellation
// of the already committed liquidation. A replacement needs the normal terminal pass.
export const resumeResidualClose = (request: {
  readonly input: MutationIntentInput
  readonly cycle: AutonomousCycle
  readonly closure: ExecutionCycleClosure
  readonly exit: Order
  readonly facts: ReconciliationPassResult
  readonly inventory: bigint
  readonly observedAt: string
  readonly maxAgeMs: number
  readonly canCancel: boolean
}) =>
  Effect.gen(function* () {
    const { input, cycle, closure, exit, facts, inventory, observedAt, maxAgeMs, canCancel } = request
    const wait: PreparedMutationCycleStep = {
      _tag: 'Wait',
      observedAt,
      waitReason: 'PROTECTION_AWAITING_RECONCILIATION',
    }
    const { document } = closure
    const state = facts.brokerState
    const ocoParentExit =
      exit.orderType === OrderType.Limit && exit.parentBrokerOrderId === undefined && exit.intentId !== undefined
        ? Option.match(
            yield* (yield* IntentStore).read(exit.intentId).pipe(Effect.orElseSucceed(() => Option.none())),
            {
              onNone: () => false,
              onSome: (stored) => isOcoProtection(stored.intent.protection),
            },
          )
        : false
    if (
      closure.cycleId !== cycle.identity.cycleId ||
      closure.entryDecisionHash !== cycle.bindings.decisionHash ||
      Result.isFailure(validateBoundMutationDocument({ ...input, mutationPhase: 'CLOSE' }, cycle, document)) ||
      !document.dispatchable ||
      document.riskBlock !== undefined ||
      document.targetPlan.status !== TargetPlanStatus.Planned ||
      document.orderedIntentIds.length === 0 ||
      document.targetPlan.intentTargets.length !== document.orderedIntentIds.length ||
      document.deltaRisk.length !== document.orderedIntentIds.length ||
      state.account.accountId !== input.accountId ||
      state.reconciliation.accountId !== input.accountId ||
      facts.report.reconciliation.accountId !== input.accountId ||
      state.reconciliation.contentHash !== facts.report.reconciliation.contentHash ||
      exit.accountId !== input.accountId ||
      !facts.report.metrics.accountingExact ||
      state.unknownOrderCount !== 0 ||
      state.reconciliation.status !== facts.report.reconciliation.status ||
      !terminalOrder(exit.status) ||
      (exit.orderType !== OrderType.StopLimit && !isPartialTarget(exit, ocoParentExit)) ||
      BigInt(exit.filledQuantityAtoms) <= 0n
    )
      return wait
    const planned = executionDecisionPlannerInput(document)?.brokerState.orders.find(
      (o) => o.brokerOrderId === exit.brokerOrderId,
    )
    if (
      planned === undefined ||
      planned.accountId !== exit.accountId ||
      planned.clientOrderId !== exit.clientOrderId ||
      planned.intentId !== exit.intentId ||
      planned.symbol !== exit.symbol ||
      planned.side !== exit.side ||
      planned.orderType !== exit.orderType ||
      planned.quantityAtoms !== exit.quantityAtoms ||
      planned.filledQuantityAtoms !== exit.filledQuantityAtoms ||
      planned.parentBrokerOrderId !== exit.parentBrokerOrderId ||
      planned.stopPriceMicros !== exit.stopPriceMicros ||
      planned.limitPriceMicros !== exit.limitPriceMicros ||
      !(
        terminalOrder(planned.status) ||
        (planned.status === OrderStatus.PartiallyFilled && document.plannerInput?.protectionClose !== undefined)
      )
    )
      return wait

    const preparedIntents = yield* readPreparedExecutionIntents(document)
    const symbolPrepared = preparedIntents.filter((candidate) => candidate.intent.symbol === exit.symbol)
    if (symbolPrepared.length !== 1) return wait
    const [prepared] = symbolPrepared
    if (prepared?.stored === undefined || prepared.target.targetQuantityAtoms !== '0') return wait
    const {
      stored: { intent, decision },
      riskBinding,
      latestSubmit,
      latestCancel,
    } = prepared
    const quantity = BigInt(intent.quantityAtoms)
    if (
      intent.state === IntentState.Terminal ||
      intent.symbol !== exit.symbol ||
      intent.side !== exit.side ||
      intent.orderType !== OrderType.Limit ||
      intent.protection !== undefined ||
      intent.replanGenerationHash !== document.replanGenerationHash ||
      intent.riskDecisionId !== riskBinding.evaluation.decision.decisionId ||
      (decision !== undefined && decision.decisionId !== intent.riskDecisionId) ||
      quantity <= 0n ||
      quantity > BigInt(exit.quantityAtoms ?? '0') - BigInt(exit.filledQuantityAtoms) ||
      BigInt(prepared.target.currentQuantityAtoms) !== (intent.side === OrderSide.Sell ? quantity : -quantity) ||
      latestSubmit?.intentId !== intent.intentId ||
      (latestCancel !== undefined && latestCancel.intentId !== intent.intentId)
    )
      return wait
    const recovery = decidePreparedMutationRecovery(intent, latestSubmit, latestCancel)
    if (Result.isFailure(recovery) || recovery.success._tag === 'NoRecovery') return wait
    const pending = recovery.success
    // Confirm the persisted request actually belongs to this exact intent and broker order.
    if (
      Result.isFailure(validateRecovery(intent, latestSubmit, undefined)) ||
      (latestCancel !== undefined &&
        (latestCancel.brokerOrderId !== latestSubmit.brokerOrderId ||
          Result.isFailure(validateRecovery(intent, latestCancel, undefined))))
    )
      return wait
    const matches = state.orders.filter(
      (o) =>
        o.intentId === intent.intentId ||
        o.clientOrderId === intent.clientOrderId ||
        o.brokerOrderId === latestSubmit.brokerOrderId ||
        o.brokerOrderId === latestCancel?.brokerOrderId,
    )
    const [order] = matches
    if (
      matches.length > 1 ||
      state.orders.some((o) => o !== order && !terminalOrder(o.status) && o.symbol === exit.symbol) ||
      !freshExitEvidence(state, order !== undefined ? [exit, order] : [exit], Date.parse(observedAt), maxAgeMs) ||
      state.reconciliation.reconciledAt < pending.event.occurredAt ||
      state.positionsObservedAt < pending.event.occurredAt ||
      state.ordersObservedAt < pending.event.occurredAt ||
      state.account.observedAt < pending.event.occurredAt ||
      state.positions.some(
        (p) =>
          p.accountId !== intent.accountId || (p.symbol === intent.symbol && p.observedAt < pending.event.occurredAt),
      ) ||
      !onlyThisMutation(facts, intent)
    )
      return wait
    const filled = BigInt(order?.filledQuantityAtoms ?? '0')
    if (inventory !== quantity - filled || filled < 0n || filled > quantity) return wait
    if (
      order !== undefined &&
      (order.intentId !== intent.intentId ||
        order.clientOrderId !== intent.clientOrderId ||
        order.accountId !== intent.accountId ||
        order.side !== intent.side ||
        order.symbol !== intent.symbol ||
        order.orderType !== intent.orderType ||
        order.timeInForce !== intent.timeInForce ||
        order.limitPriceMicros !== intent.limitPriceMicros ||
        order.quantityAtoms !== intent.quantityAtoms ||
        order.parentBrokerOrderId !== undefined ||
        order.notionalMicros !== undefined ||
        order.stopPriceMicros !== undefined ||
        order.observedAt < pending.event.occurredAt ||
        [latestSubmit, latestCancel].some(
          (event) => event?.brokerOrderId !== undefined && event.brokerOrderId !== order.brokerOrderId,
        ) ||
        (filled === quantity) !== (order.status === OrderStatus.Filled) ||
        (!terminalOrder(order.status) && filled > 0n !== (order.status === OrderStatus.PartiallyFilled)))
    )
      return wait
    const intentId = intent.intentId
    if (pending._tag === 'Recover') {
      if (!mutationRecoveryIsDue(pending.event, observedAt))
        return { _tag: 'Wait', observedAt, waitReason: 'MUTATION_RECOVERY_BACKOFF' } as const
      return {
        _tag: 'Execute',
        observedAt,
        intentId,
        action: pending.operation === MutationOperation.Cancel ? 'RECOVER_CANCEL' : 'RECOVER_SUBMIT',
      } as const
    }
    if (
      order === undefined ||
      state.reconciliation.status !== ReconciliationStatus.Exact ||
      Result.isFailure(cancellationIdentity(latestSubmit)) ||
      (order.status !== OrderStatus.New && order.status !== OrderStatus.PartiallyFilled)
    )
      return wait
    if (
      canCancel &&
      observedAt >= executionSubmitExpiresAt(document.expiresAt, riskBinding.evaluation.decision.expiresAt)
    )
      return { _tag: 'Execute', observedAt, intentId, action: 'CANCEL' } as const
    return { _tag: 'Wait', observedAt, waitReason: 'intent-nonterminal' } as const
  })
