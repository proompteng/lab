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
  isBracketProtection,
  isOcoProtection,
  type Intent,
  type Order,
} from '../execution/contracts'
import { IntentStore, type StoredIntent } from '../execution/intents/domain'
import { jevProfitTargetHoldingDeadlineAt } from '../jev/exit'
import type { ReconciliationPassResult } from '../reconciler'
import { executionDecisionPlannerInput } from '../shadow-decision-contract'
import { TargetPlanStatus } from '../target-planner/index'
import {
  decidePreparedMutationRecovery,
  executionSubmitExpiresAt,
  mutationRecoveryIsDue,
  workingCloseOrderCancelDueAt,
  type PreparedMutationCycleStep,
} from './mutation-decisions'
import {
  readPreparedExecutionIntents,
  validateBoundMutationDocument,
  type MutationIntentInput,
} from './mutation-intent-interpreter'
import { MutationRecoveryBackoffHints } from './recovery-driver/deadlines'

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
  readonly exits: readonly Order[]
  readonly protective: readonly StoredIntent[]
  readonly facts: ReconciliationPassResult
  readonly inventory: bigint
  readonly observedAt: string
  readonly maxAgeMs: number
  readonly canCancel: boolean
  readonly closeSubmitCutoffAt?: string
}) =>
  Effect.gen(function* () {
    const { input, cycle, closure, exits, protective, facts, inventory, observedAt, maxAgeMs, canCancel } = request
    const wait: PreparedMutationCycleStep = {
      _tag: 'Wait',
      observedAt,
      waitReason: 'PROTECTION_AWAITING_RECONCILIATION',
    }
    const [exit] = exits
    if (exit === undefined) return wait
    const { document } = closure
    const state = facts.brokerState
    const ocoParentExit =
      exit.orderType === OrderType.Limit && exit.parentBrokerOrderId === undefined && exit.intentId !== undefined
        ? Option.match(yield* (yield* IntentStore).read(exit.intentId), {
            onNone: () => false,
            onSome: (stored) => isOcoProtection(stored.intent.protection),
          })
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
    const plannedOrders = executionDecisionPlannerInput(document)?.brokerState.orders ?? []
    const changed = (order: Order) => {
      const planned = plannedOrders.find((candidate) => candidate.brokerOrderId === order.brokerOrderId)
      return (
        planned === undefined ||
        planned.accountId !== order.accountId ||
        planned.clientOrderId !== order.clientOrderId ||
        planned.intentId !== order.intentId ||
        planned.symbol !== order.symbol ||
        planned.side !== order.side ||
        planned.orderType !== order.orderType ||
        planned.quantityAtoms !== order.quantityAtoms ||
        planned.filledQuantityAtoms !== order.filledQuantityAtoms ||
        planned.parentBrokerOrderId !== order.parentBrokerOrderId ||
        planned.stopPriceMicros !== order.stopPriceMicros ||
        planned.limitPriceMicros !== order.limitPriceMicros ||
        !(
          terminalOrder(planned.status) ||
          (planned.status === OrderStatus.PartiallyFilled && document.plannerInput?.protectionClose !== undefined)
        )
      )
    }
    if (changed(exit)) return wait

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
    if (exits.length > 1) {
      // A canceled target can be followed by another partial exit. Each replacement must
      // cover exactly the balance from its predecessor, up to the committed close amount.
      const ids = new Set(exits.map((order) => order.intentId))
      const owners = protective
        .filter(({ intent }) => ids.has(intent.intentId))
        .map(({ intent }) => intent)
        .toSorted((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
      if (ids.size !== exits.length || owners.length !== exits.length) return wait
      let balance: bigint | undefined
      for (const owner of owners) {
        const size = BigInt(owner.quantityAtoms)
        if (
          owner.state !== IntentState.Terminal ||
          owner.protection === undefined ||
          owner.cycleId !== closure.cycleId ||
          owner.accountId !== exit.accountId ||
          owner.symbol !== exit.symbol ||
          owner.createdAt > closure.createdAt ||
          (!isBracketProtection(owner.protection) &&
            owner.protection.entryDecisionHash !== closure.entryDecisionHash) ||
          (balance !== undefined && size !== balance)
        )
          return wait
        const fills = state.orders.filter(
          (order) =>
            order.intentId === owner.intentId && order.side === exit.side && BigInt(order.filledQuantityAtoms) > 0n,
        )
        if (
          fills.length === 0 ||
          !freshExitEvidence(state, fills, Date.parse(observedAt), maxAgeMs) ||
          fills.some((order) => !terminalOrder(order.status) || order.observedAt < owner.createdAt || changed(order))
        )
          return wait
        balance = size - fills.reduce((sum, order) => sum + BigInt(order.filledQuantityAtoms), 0n)
      }
      if (
        document.replanGenerationHash === undefined
          ? balance !== quantity
          : balance === undefined || quantity <= 0n || quantity > balance
      )
        return wait
    }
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
      const reconciledTerminalOrder = order !== undefined && terminalOrder(order.status)
      if (!reconciledTerminalOrder && !mutationRecoveryIsDue(pending.event, observedAt)) {
        const dueAtMs = Date.parse(pending.event.occurredAt) + pending.event.consistencyDelayMs
        if (Number.isSafeInteger(dueAtMs)) {
          ;(yield* MutationRecoveryBackoffHints)?.recordDueAtMs(dueAtMs)
        }
        return { _tag: 'Wait', observedAt, waitReason: 'MUTATION_RECOVERY_BACKOFF' } as const
      }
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
    const profitTarget =
      document.strategyDecision?.schemaVersion === 'bayn.jev-exit-target.v5' ? document.strategyDecision : undefined
    const profitHoldingDeadline = jevProfitTargetHoldingDeadlineAt(profitTarget)
    if (Result.isFailure(profitHoldingDeadline)) return wait
    const submitExpiresAt = executionSubmitExpiresAt(
      request.closeSubmitCutoffAt ?? document.expiresAt,
      riskBinding.evaluation.decision.expiresAt,
    )
    const cancelDueAt = workingCloseOrderCancelDueAt({
      intent,
      mutationPhase: 'CLOSE',
      submitExpiresAt,
      ...(profitHoldingDeadline.success === undefined
        ? {}
        : { profitHoldingDeadlineAt: profitHoldingDeadline.success }),
    })
    if (canCancel && observedAt >= (cancelDueAt ?? submitExpiresAt))
      return { _tag: 'Execute', observedAt, intentId, action: 'CANCEL' } as const
    return {
      _tag: 'Wait',
      observedAt,
      waitReason: 'intent-nonterminal',
      ...(canCancel && cancelDueAt !== undefined ? { closeCancelDueAt: cancelDueAt } : {}),
    } as const
  })
