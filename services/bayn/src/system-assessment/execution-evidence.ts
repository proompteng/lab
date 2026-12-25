import { Be30CommandSchema } from '../execution/be30'
import { Result, Schema } from 'effect'

import { MutationOperation } from '../broker/alpaca-mutations/model'
import { OrderSchema, OrderSide, OrderStatus, TimeInForce, isBracketProtection } from '../execution/contracts'
import {
  decisionSourceRows,
  isSnapshotExecutionMarketDataBinding,
  reconstructBoundIntradaySnapshot,
  reconciledPositionLiquidationBindingSchemaVersion,
} from '../shadow-decision-contract'
import { SystemAssessmentError } from './economics'
import { JevResearchPolicy } from '../jev/acceptance'
import { RetainedSystemSourceCutSchema, type SystemSourceCut } from './source-cut'
import { ExecutionEvidenceKind, type FillRealismSchema } from './realism'
import { canonicalHashV1Result } from '../hash'
import { Sha256Schema, UtcInstantSchema } from '../schemas'
import { executionOrderPlans, executionPositionDirections, type ExecutionOrderPlan } from './execution-plans'
import type { ObservedExecutionFillSchema } from './execution-capture'
import { resolveExecutionOrderTerms } from './execution-order-terms'
import { compareCodePoint } from '../compare'

export const ObservedExecutionOrderSchema = Schema.Struct({
  eventId: Sha256Schema,
  occurredAt: UtcInstantSchema,
  order: OrderSchema,
  be30: Schema.optionalKey(Be30CommandSchema),
})

export const captureExecutionOrders = (
  plans: ReadonlyMap<string, ExecutionOrderPlan>,
  observations: readonly (typeof ObservedExecutionOrderSchema.Type)[],
  accountId: string,
  authorityGenerationHash: string,
) =>
  Result.gen(function* () {
    const orders = []
    const seen = new Set<string>()
    for (const observation of observations) {
      const order = observation.order
      const owner = order.intentId === undefined ? undefined : plans.get(order.intentId)
      if (
        owner === undefined ||
        owner.document.bindings.accountId !== accountId ||
        owner.document.bindings.authorityGenerationHash !== authorityGenerationHash ||
        order.accountId !== accountId ||
        order.symbol !== owner.target.symbol ||
        seen.has(order.brokerOrderId)
      )
        return yield* Result.fail(
          new SystemAssessmentError({ message: 'Captured order identity differs from its decision or is duplicated' }),
        )
      seen.add(order.brokerOrderId)
      orders.push({
        intentId: order.intentId,
        decisionId: owner.decisionId,
        authorityGenerationHash,
        sourceHash: yield* canonicalHashV1Result(observation),
        ...observation,
      })
    }
    return yield* Schema.decodeUnknownResult(RetainedSystemSourceCutSchema.fields.orders)(orders)
  })

export const captureExecutionFills = (
  plans: ReadonlyMap<string, ExecutionOrderPlan>,
  observations: readonly (typeof ObservedExecutionFillSchema.Type)[],
  accountId: string,
  authorityGenerationHash: string,
) =>
  Result.gen(function* () {
    const fills = []
    for (const observation of observations) {
      const { fill } = observation
      const plan = fill.intentId === undefined ? undefined : plans.get(fill.intentId)
      if (
        plan === undefined ||
        fill.accountId !== accountId ||
        plan.document.bindings.accountId !== accountId ||
        plan.document.bindings.authorityGenerationHash !== authorityGenerationHash ||
        plan.target.symbol !== fill.symbol
      )
        return yield* Result.fail(
          new SystemAssessmentError({ message: 'Actual fill lacks its exact owned execution plan' }),
        )
      fills.push({
        fillId: observation.eventId,
        sourceSequence: observation.sourceSequence,
        brokerOrderId: fill.brokerOrderId,
        intentId: plan.intentId,
        decisionId: plan.decisionId,
        sourceHash: yield* canonicalHashV1Result(observation),
        side: fill.side,
        quantityAtoms: fill.quantityAtoms,
        priceAtoms: fill.priceAtoms,
        occurredAt: fill.occurredAt,
      })
    }
    return fills
  })

const retainedIncumbentExecution = Schema.Struct({
  capturedAt: UtcInstantSchema,
  decisions: RetainedSystemSourceCutSchema.fields.decisions,
  protectionIntents: RetainedSystemSourceCutSchema.fields.protectionIntents,
  fills: RetainedSystemSourceCutSchema.fields.fills,
  execution: Schema.optionalKey(
    Schema.Struct({
      decisionAdmissions: RetainedSystemSourceCutSchema.fields.decisionAdmissions,
      decisionVisibilityObserved: Schema.optionalKey(Schema.Literal(true)),
      mutations: RetainedSystemSourceCutSchema.fields.mutations,
      orders: RetainedSystemSourceCutSchema.fields.orders,
    }),
  ),
})
const isIncumbentAccount = Schema.is(Schema.Struct({ policy: Schema.Literal(JevResearchPolicy.Incumbent) }))

export const readRetainedIncumbentExecution = (sourceMaterial: unknown) =>
  Result.gen(function* () {
    const { accounts } = yield* Schema.decodeUnknownResult(
      Schema.Struct({ accounts: Schema.optionalKey(Schema.Array(Schema.Unknown)) }),
    )(sourceMaterial)
    const raw = accounts?.find(isIncumbentAccount)
    if (raw === undefined || !('execution' in raw)) return null
    const {
      capturedAt: asOf,
      execution,
      ...retained
    } = yield* Schema.decodeUnknownResult(retainedIncumbentExecution)(raw)
    return execution === undefined ? null : { ...retained, asOf, ...execution }
  })

/** Replace supplied order facts with the exact durable plan and measured broker routing. */
export const bindExecutionEvidence = (
  suppliedFills: readonly (typeof FillRealismSchema.Type)[],
  cut: Pick<SystemSourceCut, 'asOf' | 'decisions' | 'protectionIntents' | 'orders' | 'fills' | 'mutations'>,
  authorityGenerationHash: string,
) =>
  Result.gen(function* () {
    const plans = yield* executionOrderPlans(cut.decisions, cut.protectionIntents)
    const directions = executionPositionDirections(plans)
    const missing: string[] = []
    const sources = new Set<string>()
    const fills = suppliedFills.filter((f) => !cut.fills.some((actual) => actual.fillId === f.fillId))
    const cumulative = new Map<string, bigint>()
    const totals = new Map<string, bigint>()
    for (const fill of cut.fills)
      totals.set(fill.brokerOrderId, (totals.get(fill.brokerOrderId) ?? 0n) + BigInt(fill.quantityAtoms))
    const orders = new Map(cut.orders.map((row) => [row.order.brokerOrderId, row]))
    if (orders.size !== cut.orders.length)
      return yield* Result.fail(new SystemAssessmentError({ message: 'Duplicate retained broker order' }))
    for (const row of cut.orders) {
      if (
        row.order.observedAt <= cut.asOf &&
        BigInt(row.order.filledQuantityAtoms) > (totals.get(row.order.brokerOrderId) ?? 0n)
      )
        missing.push(`MISSING_RETAINED_ORDER_FILLS:${row.order.brokerOrderId}`)
    }
    const children = new Map<string, SystemSourceCut['orders'][number][]>()
    for (const row of cut.orders) {
      if (
        row.sourceHash !==
        (yield* canonicalHashV1Result({
          eventId: row.eventId,
          occurredAt: row.occurredAt,
          order: row.order,
          ...(row.be30 === undefined ? {} : { be30: row.be30 }),
        }))
      )
        return yield* Result.fail(
          new SystemAssessmentError({ message: 'Retained broker order receipt hash differs from its material' }),
        )
      const parent = row.order.parentBrokerOrderId
      if (parent !== undefined) {
        const group = children.get(parent)
        if (group === undefined) children.set(parent, [row])
        else group.push(row)
      }
    }
    const inventory = new Map<string, bigint>()
    for (const actual of cut.fills.toSorted(
      (a, b) =>
        compareCodePoint(a.occurredAt, b.occurredAt) ||
        (BigInt(a.sourceSequence) < BigInt(b.sourceSequence)
          ? -1
          : BigInt(a.sourceSequence) > BigInt(b.sourceSequence)
            ? 1
            : compareCodePoint(a.fillId, b.fillId)),
    )) {
      if (actual.occurredAt > cut.asOf)
        return yield* Result.fail(
          new SystemAssessmentError({ message: 'Retained broker fill occurred after its source cut' }),
        )
      const quantity = (cumulative.get(actual.brokerOrderId) ?? 0n) + BigInt(actual.quantityAtoms)
      cumulative.set(actual.brokerOrderId, quantity)
      const ownedPlan = plans.get(actual.intentId)
      if (ownedPlan !== undefined) {
        const owned = inventory.get(ownedPlan.positionOwnerDecisionId) ?? 0n
        const balance =
          owned +
          (directions.get(ownedPlan.positionOwnerDecisionId) ?? 1n) *
            (actual.side === OrderSide.Buy ? 1n : -1n) *
            BigInt(actual.quantityAtoms)
        if (balance < 0n)
          return yield* Result.fail(
            new SystemAssessmentError({ message: 'Execution fills exceed the owned chronological inventory' }),
          )
        inventory.set(ownedPlan.positionOwnerDecisionId, balance)
      }
      const supplied = suppliedFills.find((f) => f.fillId === actual.fillId)
      if (supplied === undefined) {
        missing.push(`MISSING_ACTUAL_FILL:${actual.fillId}`)
        continue
      }
      if (
        supplied.kind !== ExecutionEvidenceKind.Broker ||
        supplied.intentId !== actual.intentId ||
        supplied.orderId !== actual.brokerOrderId ||
        supplied.decisionId !== actual.decisionId ||
        supplied.fillPriceAtoms !== actual.priceAtoms ||
        supplied.fillQuantityAtoms !== actual.quantityAtoms ||
        supplied.filledAt !== actual.occurredAt ||
        supplied.side !== actual.side ||
        supplied.positionOwnerGenerationHash !== authorityGenerationHash ||
        supplied.sourceHash !== actual.sourceHash
      )
        return yield* Result.fail(new SystemAssessmentError({ message: 'Fill differs from its actual broker receipt' }))
      sources.add(actual.sourceHash)
      const plan = ownedPlan
      const document = plan?.document
      const target = plan?.target
      const risk = plan?.risk
      const planner = document?.plannerInput
      if (
        plan === undefined ||
        document === undefined ||
        target === undefined ||
        risk === undefined ||
        planner === undefined
      ) {
        missing.push(`MISSING_DURABLE_ORDER_TERMS:${actual.fillId}`)
        fills.push(supplied)
        continue
      }
      if (actual.decisionId !== plan.decisionId)
        return yield* Result.fail(
          new SystemAssessmentError({ message: 'Actual fill differs from its owned execution decision' }),
        )
      if (!document.dispatchable || document.bindings.authorityGenerationHash !== authorityGenerationHash)
        return yield* Result.fail(
          new SystemAssessmentError({ message: 'Filled order differs from the admitted decision or generation' }),
        )
      const receipt = orders.get(actual.brokerOrderId)
      const root =
        receipt?.order.parentBrokerOrderId === undefined ? receipt : orders.get(receipt.order.parentBrokerOrderId)
      if (receipt === undefined || root === undefined) {
        missing.push(`MISSING_BROKER_ORDER:${actual.fillId}`)
        fills.push(supplied)
        continue
      }
      const group = children.get(root.order.brokerOrderId) ?? []
      if ([root, ...group].some((row) => row.order.observedAt > cut.asOf)) {
        missing.push(`UNOBSERVED_BROKER_ORDER:${actual.fillId}`)
        fills.push(supplied)
        continue
      }
      const terms = yield* resolveExecutionOrderTerms(actual.brokerOrderId, root, group, plan)
      if (terms._tag === 'Missing') {
        missing.push(`${terms.reason}:${actual.fillId}`)
        fills.push(supplied)
        continue
      }
      if (terms.order.side !== actual.side)
        return yield* Result.fail(new SystemAssessmentError({ message: 'Filled side differs from its broker order' }))
      if ([root, ...group].some((row) => row.occurredAt > row.order.observedAt))
        return yield* Result.fail(
          new SystemAssessmentError({ message: 'Broker order occurrence follows its observation' }),
        )
      const terminal = [OrderStatus.Filled, OrderStatus.Canceled, OrderStatus.Expired, OrderStatus.Replaced].includes(
        terms.order.status,
      )
      if (
        terminal &&
        (BigInt(terms.order.filledQuantityAtoms) !== totals.get(actual.brokerOrderId) ||
          (terms.order.status === OrderStatus.Filled
            ? terms.order.filledQuantityAtoms !== terms.quantityAtoms
            : BigInt(terms.order.filledQuantityAtoms) >= BigInt(terms.quantityAtoms)))
      )
        return yield* Result.fail(
          new SystemAssessmentError({ message: 'Terminal broker order differs from its captured fills' }),
        )
      if (quantity > BigInt(terms.quantityAtoms))
        return yield* Result.fail(
          new SystemAssessmentError({ message: 'Execution fills exceed the sealed order quantity' }),
        )
      if (plan.protectionIntent !== null) sources.add(plan.protectionIntent.sourceHash)
      for (const row of [root, ...group]) sources.add(row.sourceHash)
      const binding = document.bindings.executionMarketData
      const rows = document.executionMarketDataRows ?? decisionSourceRows(document)
      const snapshot =
        binding !== undefined && rows !== undefined && isSnapshotExecutionMarketDataBinding(binding)
          ? reconstructBoundIntradaySnapshot(binding, rows)
          : undefined
      const quote = snapshot?.latestQuotes[target.symbol]
      const quoteSource =
        quote !== undefined && binding !== undefined && isSnapshotExecutionMarketDataBinding(binding)
          ? binding.streaming.records.find(
              (r) =>
                r.sourceTopic === quote.sourceTopic &&
                r.sourcePartition === quote.sourcePartition &&
                r.sourceOffset === quote.sourceOffset,
            )
          : undefined
      const bid = planner.referencePrices.bidPriceMicros[target.symbol]
      const ask = planner.referencePrices.askPriceMicros[target.symbol]
      const routing = cut.mutations
        .filter(
          (m) =>
            m.authorityGenerationHash === authorityGenerationHash &&
            m.event.intentId === actual.intentId &&
            m.event.operation === MutationOperation.Submit,
        )
        .toSorted((a, b) => a.event.sequence - b.event.sequence)
        .find((m) => m.event.routing !== undefined)?.event.routing
      let fill = {
        ...supplied,
        requestedQuantityAtoms: terms.quantityAtoms,
        cumulativeFilledQuantityAtoms: quantity.toString(),
        quantityStepAtoms: planner.precision.quantityIncrementAtoms,
        limitPriceAtoms: (BigInt(terms.limitPriceMicros) * 1000n).toString(),
        priceTickAtoms: (BigInt(planner.precision.priceIncrementMicros) * 1000n).toString(),
        submissionDeadlineAt: plan.submissionDeadlineAt,
        supportedCapacityAtoms: null,
        capacitySourceHash: null,
      }
      if (terms.order.timeInForce === TimeInForce.Day && document.executionSession !== undefined)
        fill = {
          ...fill,
          expiresAt:
            [
              document.executionSession.executionSession.closeAt,
              ...(terminal ? [receipt.occurredAt] : []),
            ].toSorted()[0] ?? document.executionSession.executionSession.closeAt,
        }
      else if ([TimeInForce.ImmediateOrCancel, TimeInForce.GoodUntilCanceled].includes(terms.order.timeInForce)) {
        if (!terminal) missing.push(`MISSING_${terms.order.timeInForce}_TERMINAL_ORDER:${actual.fillId}`)
        else {
          fill = { ...fill, expiresAt: receipt.occurredAt }
        }
      } else missing.push(`MISSING_ORDER_EXPIRY:${actual.fillId}`)
      if (routing === undefined || routing.requestDispatchedAt === null || routing.completedAt > cut.asOf)
        missing.push(`MISSING_BROKER_ROUTING:${actual.fillId}`)
      else fill = { ...fill, routingStartedAt: routing.startedAt, requestDispatchedAt: routing.requestDispatchedAt }
      const shortOwner = directions.get(plan.positionOwnerDecisionId) === -1n
      if (
        plan.protectionIntent !== null ||
        (isBracketProtection(plan.risk.protection) && actual.brokerOrderId !== root.order.brokerOrderId)
      ) {
        const protectionSource = plan.protectionIntent?.sourceHash ?? document.contentHash
        sources.add(protectionSource)
        fill = {
          ...fill,
          pricing: {
            _tag: 'NativeProtection',
            sourceHash: protectionSource,
            availableAt: plan.protectionIntent?.riskDecision.decidedAt ?? document.createdAt,
            ...(shortOwner ? { positionSide: 'SHORT' as const } : {}),
          },
        }
      } else if (binding?.schemaVersion === reconciledPositionLiquidationBindingSchemaVersion) {
        const held = binding.positions.find((position) => position.symbol === target.symbol)
        const heldQuantity = BigInt(held?.quantityAtoms ?? '0')
        if (
          heldQuantity === 0n ||
          actual.side !== (heldQuantity < 0n ? OrderSide.Buy : OrderSide.Sell) ||
          quantity > (heldQuantity < 0n ? -heldQuantity : heldQuantity) ||
          document.targetPlan.executionTerms?.executionPurpose !== 'forced-close'
        )
          return yield* Result.fail(
            new SystemAssessmentError({ message: 'Reconciled liquidation cannot price an entry' }),
          )
        const sourceHash = yield* canonicalHashV1Result(binding)
        sources.add(sourceHash)
        fill = {
          ...fill,
          pricing: {
            _tag: 'ReconciledLiquidation',
            sourceHash,
            availableAt: binding.observedAt,
            ...(heldQuantity < 0n ? { positionSide: 'SHORT' as const } : {}),
          },
        }
      } else if (
        quote === undefined ||
        quoteSource === undefined ||
        bid === undefined ||
        ask === undefined ||
        binding === undefined ||
        !isSnapshotExecutionMarketDataBinding(binding)
      )
        missing.push(`MISSING_EXECUTION_QUOTE:${actual.fillId}`)
      else {
        sources.add(quoteSource.contentHash)
        fill = {
          ...fill,
          pricing: {
            _tag: 'SpotQuote',
            bidPriceAtoms: (BigInt(bid) * 1000n).toString(),
            askPriceAtoms: (BigInt(ask) * 1000n).toString(),
            sourceHash: quoteSource.contentHash,
            availableAt: new Date(quoteSource.availableAtMs).toISOString(),
            freshUntil: new Date(
              Date.parse(quote.eventAt) +
                Math.min(
                  binding.maximumQuoteAgeMs,
                  document.deltaRisk[
                    document.targetPlan.intentTargets.findIndex((target) => target.symbol === plan.target.symbol)
                  ]?.facts?.state.entryQuote?.maximumAgeMs ?? binding.maximumQuoteAgeMs,
                ),
            ).toISOString(),
          },
        }
      }
      fills.push(fill)
    }
    return { fills, missing, sources }
  })
