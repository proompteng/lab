import { Be30CommandSchema } from '../execution/be30'
import { recordedBe30Orders } from '../execution/be30-order-evidence'
import { RecordedEntryFeatureFlagsSchema } from '../feature-flags/catalog'
import { JevPositionExitPolicySchema } from './exit-policy'
import { XenonHistorySchema } from './xenon-history'
import { Context, Effect, Result, Schema } from 'effect'

import type { OperationalError } from '../errors'
import { freezeEvidence } from '../immutable-evidence'
import { createInternalFlag } from '../internal-brand'
import type { ReconciledBrokerState } from '../reconciliation/broker-model'

import {
  AccountSnapshotSchema,
  UnsignedMicrosSchema,
  FillSchema,
  OrderSchema,
  OrderSide,
  OrderStatus,
  OrderType,
  PositionSchema,
  ReconciliationSchema,
  ReconciliationStatus,
} from '../execution/contracts'
import { SettledOrderTailSchema, reconciledStateHash } from '../reconciliation/broker-model'
import { actualAlphaProtectionPrices } from '../strategy/intraday-alpha/exit-plan'
import {
  defaultXenonIntradayCorePolicy as xenon,
  xenonWaveBaseHoldMinutes,
} from '../strategy/xenon-intraday-core/policy'
import {
  Sha256Schema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
  UtcInstantSchema,
  strictParseOptions,
} from '../schemas'
import { JevContractError } from './contract'
import { SessionStoppedSidesSchema } from './session-stop-cooldown'
import {
  isIntradayAlphaExitPlan,
  isShortExitPlan,
  entryPlanPriceMicros,
  type FundedEntryExitPlan,
} from '../strategy/funded-exit-plan'

export enum JevPurpose {
  Entry = 'ENTRY',
  Manage = 'MANAGE',
}

export const currentProtectionEvidenceVersion = 'bayn.jev-protection-evidence.v2' as const

const ReconciledStateSchema = Schema.Struct({
  account: AccountSnapshotSchema,
  positions: Schema.Array(PositionSchema),
  positionsObservedAt: UtcInstantSchema,
  orders: Schema.Array(OrderSchema),
  ordersObservedAt: UtcInstantSchema,
  settledOrderTail: Schema.optionalKey(SettledOrderTailSchema),
  accountingHash: Sha256Schema,
  reconciliation: ReconciliationSchema,
  unknownOrderCount: Schema.Literal(0),
})

export const JevInventoryDebitSchema = Schema.Struct({
  quantityAtoms: UnsignedMicrosSchema,
  costBasisMicros: UnsignedMicrosSchema,
})

export const JevEntryRiskBudgetSchema = Schema.Struct({
  sessionDrawdown: Schema.Struct({
    priorDenial: Schema.Boolean,
    highWaterEquityMicros: UnsignedMicrosSchema,
    maxDrawdownBpsFloor: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10_000 })),
  }),
  dayStartEquityMicros: UnsignedMicrosSchema,
  peakEquityMicros: UnsignedMicrosSchema,
  maxDailyLossMicros: UnsignedMicrosSchema,
  maxDrawdownMicros: UnsignedMicrosSchema,
  lastEquityMicros: Schema.optionalKey(UnsignedMicrosSchema),
})
export type JevEntryRiskBudget = typeof JevEntryRiskBudgetSchema.Type

const Base = Schema.Union([
  Schema.Struct({
    purpose: Schema.Literal(JevPurpose.Entry),
    brokerState: ReconciledStateSchema,
    protectionActivity: Schema.optionalKey(
      Schema.Record(StrictNonEmptyStringSchema, Schema.Literals(['WORKING', 'HELD', 'INACTIVE'])),
    ),
    concurrentDisjointPositions: Schema.optionalKey(Schema.Literal(true)),
    sessionStoppedSides: Schema.optionalKey(SessionStoppedSidesSchema),
    entryRiskBudget: Schema.optionalKey(JevEntryRiskBudgetSchema),
  }),
  Schema.Struct({
    purpose: Schema.Literal(JevPurpose.Manage),
    protectionEvidenceVersion: Schema.optionalKey(Schema.Literal(currentProtectionEvidenceVersion)),
    concurrentDisjointPositions: Schema.optionalKey(Schema.Literal(true)),
    managedSymbol: Schema.optionalKey(SymbolSchema),
    brokerState: ReconciledStateSchema,
    entryDecisionHash: Sha256Schema,
    exitPolicy: JevPositionExitPolicySchema,
    xenonHistory: Schema.optionalKey(XenonHistorySchema),
    entryFeatureFlags: Schema.optionalKey(RecordedEntryFeatureFlagsSchema),
    xenonOpeningEntryOnly: Schema.optionalKey(Schema.Literal(true)),
    be30Command: Schema.optionalKey(Be30CommandSchema),
    protectionIntentIds: Schema.Array(Sha256Schema).check(Schema.isUnique()),
    exitRequestedAt: Schema.NullOr(UtcInstantSchema),
    profitExitRequested: Schema.Boolean,
    entryIntentIds: Schema.Array(Sha256Schema).check(Schema.isMinLength(1), Schema.isUnique()),
    entryFills: Schema.Array(FillSchema).check(Schema.isMinLength(1)),
    entryInventoryDebit: JevInventoryDebitSchema,
    protectionDisposals: JevInventoryDebitSchema,
  }),
])

const isKnownProtectionOrderForHeldPosition = (
  order: typeof OrderSchema.Type,
  heldBySymbol: ReadonlyMap<string, bigint>,
): boolean => {
  if (order.intentId === undefined) return false
  const heldQty = heldBySymbol.get(order.symbol) ?? 0n
  if (heldQty === 0n) return false
  const expectedExitSide = heldQty < 0n ? OrderSide.Buy : OrderSide.Sell
  return (
    order.side === expectedExitSide && (order.orderType === OrderType.StopLimit || order.orderType === OrderType.Limit)
  )
}

const verifiedStopSuccessor = (context: Extract<typeof Base.Type, { purpose: JevPurpose.Manage }>) => {
  const command = context.be30Command
  if (command === undefined) return undefined
  const { brokerState: state } = context
  const result = recordedBe30Orders(command, state.orders)
  if (
    result === undefined ||
    command.entryDecisionHash !== context.entryDecisionHash ||
    command.accountId !== state.account.accountId ||
    !context.protectionIntentIds.includes(command.intentId)
  )
    return undefined
  const { snapshot, successor } = result
  const original = context.exitPolicy.plans[snapshot.symbol]
  const short = snapshot.side === 'SHORT'
  if (
    original === undefined ||
    isIntradayAlphaExitPlan(original) ||
    isShortExitPlan(original) !== short ||
    Object.keys(context.exitPolicy.plans).length !== 1 ||
    snapshot.asOf > state.ordersObservedAt ||
    snapshot.entry.filledAt !== context.entryFills.at(-1)?.occurredAt ||
    snapshot.entry.priceMicros.toString() !==
      state.positions.find((position) => position.symbol === snapshot.symbol)?.averageEntryPriceMicros ||
    original.levels.stopPriceMicros !== snapshot.protection.stopPriceMicros.toString() ||
    original.levels.stopLimitPriceMicros !== snapshot.protection.stopLimitPriceMicros.toString() ||
    original.levels.profitLimitPriceMicros !== snapshot.protection.takeProfit?.priceMicros.toString()
  )
    return undefined
  return successor
}

const validPlanHold = (plan: FundedEntryExitPlan, limit: number) => {
  const { source, maximumHoldingMinutes } = plan.levels
  if (isIntradayAlphaExitPlan(plan)) return maximumHoldingMinutes <= limit
  if ('setup' in source && source.setup === 'INSTALLED_SETUP') return maximumHoldingMinutes <= limit
  if ('setup' in source && source.setup === 'XENON_V2D') {
    return limit === xenon.maximumHoldingMinutes && maximumHoldingMinutes <= xenonWaveBaseHoldMinutes(source.tag)
  }
  return maximumHoldingMinutes === limit
}

export const isTerminalJevOrder = (status: OrderStatus) =>
  [OrderStatus.Filled, OrderStatus.Canceled, OrderStatus.Expired, OrderStatus.Rejected, OrderStatus.Replaced].includes(
    status,
  )

export const JevPortfolioSchema = Base.check(
  Schema.makeFilter((context) => {
    const issues: Schema.FilterIssue[] = []
    const state = context.brokerState
    const hash = reconciledStateHash(state)
    if (
      state.reconciliation.status !== ReconciliationStatus.Exact ||
      Result.isFailure(hash) ||
      hash.success !== state.reconciliation.expectedHash ||
      state.reconciliation.accountId !== state.account.accountId
    )
      issues.push({ path: ['brokerState'], issue: 'requires an exact reconciliation of these broker-state bytes' })
    const held = state.positions.filter((position) => BigInt(position.quantityAtoms) !== 0n)
    if (context.purpose === JevPurpose.Entry && context.protectionActivity !== undefined) {
      const activity = context.protectionActivity
      const ambiguous = state.orders.filter(
        (order) => order.status === OrderStatus.Pending || order.status === OrderStatus.PartiallyFilled,
      )
      if (
        ambiguous.length === 0 ||
        ambiguous.length !== Object.keys(activity).length ||
        ambiguous.some((order) => !Object.hasOwn(activity, order.brokerOrderId))
      )
        issues.push({ path: ['protectionActivity'], issue: 'requires the exact set of pending or partial order IDs' })
    }
    const heldBySymbol = new Map(held.map((position) => [position.symbol, BigInt(position.quantityAtoms)] as const))
    const successor = context.purpose === JevPurpose.Manage ? verifiedStopSuccessor(context) : undefined
    if (context.purpose === JevPurpose.Manage && context.be30Command !== undefined && successor === undefined)
      issues.push({
        path: ['be30Command'],
        issue: 'requires an exact stop successor and its original broker protection',
      })
    const planEntries = context.purpose === JevPurpose.Manage ? Object.entries(context.exitPolicy.plans) : []
    const isMultiLegManage =
      context.purpose === JevPurpose.Manage &&
      (context.concurrentDisjointPositions === true ||
        planEntries.length > 1 ||
        planEntries.some(([, plan]) => isIntradayAlphaExitPlan(plan)))
    if (
      state.orders.some((order) => {
        if (isTerminalJevOrder(order.status)) return false
        if (order.intentId === undefined) return true
        if (context.purpose === JevPurpose.Entry) {
          return context.concurrentDisjointPositions === true
            ? !isKnownProtectionOrderForHeldPosition(order, heldBySymbol)
            : true
        }
        const protectionPlan = context.exitPolicy.plans[order.symbol]
        if (protectionPlan === undefined) {
          // When managing a concurrent disjoint cycle, any account-owned order on a sibling symbol
          // (working entry, resting protection, or closing exit) belongs to a disjoint cycle and is
          // independently verified in verifyJevPortfolioSources.
          return !isMultiLegManage
        }
        if (
          order.side !== (isShortExitPlan(protectionPlan) ? OrderSide.Buy : OrderSide.Sell) ||
          !context.protectionIntentIds.includes(order.intentId)
        )
          return true
        const matches = (
          prices: Pick<
            typeof protectionPlan.levels,
            'profitLimitPriceMicros' | 'stopPriceMicros' | 'stopLimitPriceMicros'
          >,
        ) =>
          (order.orderType === OrderType.Limit && order.limitPriceMicros === prices.profitLimitPriceMicros) ||
          (order.orderType === OrderType.StopLimit &&
            order.stopPriceMicros === prices.stopPriceMicros &&
            order.limitPriceMicros === prices.stopLimitPriceMicros)
        if (order === successor || matches(protectionPlan.levels)) return false
        if (!isIntradayAlphaExitPlan(protectionPlan) || protectionPlan.levels.fillAnchored === undefined) return true
        const anchored = actualAlphaProtectionPrices(protectionPlan, context.entryFills)
        return Result.isFailure(anchored) || !matches(anchored.success)
      })
    )
      issues.push({ path: ['brokerState', 'orders'], issue: 'unsettled orders prevent a new model decision' })
    if (
      [state.account.observedAt, state.positionsObservedAt, state.ordersObservedAt].some(
        (at) => at > state.reconciliation.reconciledAt,
      ) ||
      state.positions.some(
        (position) => position.accountId !== state.account.accountId || position.observedAt > state.positionsObservedAt,
      ) ||
      state.orders.some(
        (order) => order.accountId !== state.account.accountId || order.observedAt > state.ordersObservedAt,
      ) ||
      (state.settledOrderTail !== undefined && state.settledOrderTail.latestObservedAt > state.ordersObservedAt) ||
      new Set(state.positions.map((position) => position.symbol)).size !== state.positions.length ||
      new Set(state.orders.map((order) => order.brokerOrderId)).size !== state.orders.length
    )
      issues.push({
        path: ['brokerState'],
        issue: 'reconciliation requires unique account-bound positions and orders observed before their snapshot',
      })
    if (context.purpose === JevPurpose.Entry) {
      if (context.concurrentDisjointPositions !== true) {
        if (held.length !== 0) issues.push({ path: ['purpose'], issue: 'entry requires a reconciled flat account' })
      } else if (
        held.some(
          (position) =>
            BigInt(position.costBasisMicros) === 0n ||
            BigInt(position.quantityAtoms) < 0n !== BigInt(position.costBasisMicros) < 0n,
        )
      ) {
        issues.push({
          path: ['brokerState', 'positions'],
          issue: 'concurrent disjoint entry requires coherent signed held positions',
        })
      }
      return issues
    }
    const scopedPlan = context.managedSymbol === undefined ? undefined : context.exitPolicy.plans[context.managedSymbol]
    if (
      context.managedSymbol !== undefined &&
      (scopedPlan === undefined ||
        !isIntradayAlphaExitPlan(scopedPlan) ||
        scopedPlan.levels.fillAnchored === undefined ||
        context.protectionEvidenceVersion !== currentProtectionEvidenceVersion ||
        !heldBySymbol.has(context.managedSymbol))
    )
      issues.push({ path: ['managedSymbol'], issue: 'per-leg management requires a held fill-anchored ETF plan' })
    const isMultiLeg = isMultiLegManage
    const plannedSymbols = new Set(Object.keys(context.exitPolicy.plans))
    const ownedHeld = isMultiLeg ? held.filter((position) => plannedSymbols.has(position.symbol)) : held
    if (
      ownedHeld.length === 0 ||
      (!isMultiLeg && ownedHeld.length !== 1) ||
      ownedHeld.length > planEntries.length ||
      ownedHeld.some(
        (position) =>
          BigInt(position.quantityAtoms) === 0n ||
          BigInt(position.costBasisMicros) === 0n ||
          BigInt(position.quantityAtoms) < 0n !== BigInt(position.costBasisMicros) < 0n,
      )
    ) {
      issues.push({
        path: ['brokerState', 'positions'],
        issue: 'management requires reconciled signed position(s) with matching cost basis',
      })
      return issues
    }
    const fills = context.entryFills
    if (context.profitExitRequested && context.exitRequestedAt === null)
      issues.push({ path: ['profitExitRequested'], issue: 'requires a durable protection cancellation request' })
    let planInvalid =
      (!isMultiLeg && planEntries.length !== 1) || ownedHeld.some((pos) => !plannedSymbols.has(pos.symbol))
    for (const [symbol, plan] of planEntries) {
      const symbolFills = fills.filter((fill) => fill.symbol === symbol)
      const heldPosition = ownedHeld.find((pos) => pos.symbol === symbol)
      if (
        plan.levels.symbol !== symbol ||
        !validPlanHold(plan, context.exitPolicy.maximumHoldingMinutes) ||
        (heldPosition !== undefined && isShortExitPlan(plan) !== BigInt(heldPosition.quantityAtoms) < 0n) ||
        symbolFills.some(
          (fill) =>
            fill.occurredAt < plan.levels.sourceEndAt ||
            (isShortExitPlan(plan)
              ? BigInt(fill.priceAtoms) < entryPlanPriceMicros(plan) * 1000n
              : BigInt(fill.priceAtoms) > entryPlanPriceMicros(plan) * 1000n),
        ) ||
        symbolFills.reduce((sum, fill) => sum + BigInt(fill.quantityAtoms), 0n) > BigInt(plan.maximumQuantityAtoms)
      ) {
        planInvalid = true
        break
      }
    }
    if (planInvalid)
      issues.push({ path: ['exitPolicy'], issue: 'actual entry fills must remain within the immutable pre-entry plan' })
    const fillIds = new Set(fills.map((fill) => fill.fillId))
    const totalHeldAbsAtoms = ownedHeld.reduce((sum, pos) => {
      const qty = BigInt(pos.quantityAtoms)
      return sum + (qty < 0n ? -qty : qty)
    }, 0n)
    if (
      fillIds.size !== fills.length ||
      fills.some((fill, index) => {
        const fillPlan = context.exitPolicy.plans[fill.symbol]
        return (
          fillPlan === undefined ||
          fill.accountId !== state.account.accountId ||
          fill.side !== (isShortExitPlan(fillPlan) ? OrderSide.Sell : OrderSide.Buy) ||
          fill.intentId === undefined ||
          !context.entryIntentIds.includes(fill.intentId) ||
          fill.occurredAt > state.positionsObservedAt ||
          (index > 0 &&
            `${fills[index - 1]?.occurredAt}|${fills[index - 1]?.fillId}` >= `${fill.occurredAt}|${fill.fillId}`) ||
          !state.orders.some(
            (order) =>
              order.intentId === fill.intentId &&
              order.brokerOrderId === fill.brokerOrderId &&
              order.clientOrderId === fill.clientOrderId &&
              order.symbol === fill.symbol &&
              order.side === fill.side,
          )
        )
      }) ||
      fills.reduce((sum, fill) => sum + BigInt(fill.quantityAtoms), 0n) -
        BigInt(context.entryInventoryDebit.quantityAtoms) -
        BigInt(context.protectionDisposals.quantityAtoms) !==
        totalHeldAbsAtoms
    )
      issues.push({
        path: ['entryFills'],
        issue:
          'complete canonical entry fills minus posted inventory debits must explain the held quantity and match reconciled orders',
      })
    for (const order of state.orders.filter((order) => {
      const orderPlan = context.exitPolicy.plans[order.symbol]
      return (
        orderPlan !== undefined &&
        order.side === (isShortExitPlan(orderPlan) ? OrderSide.Sell : OrderSide.Buy) &&
        order.intentId !== undefined &&
        context.entryIntentIds.includes(order.intentId)
      )
    })) {
      const filled = fills
        .filter((fill) => fill.brokerOrderId === order.brokerOrderId)
        .reduce((sum, fill) => sum + BigInt(fill.quantityAtoms), 0n)
      if (filled !== BigInt(order.filledQuantityAtoms))
        issues.push({ path: ['entryFills'], issue: 'fill quantities must equal the reconciled entry orders' })
    }
    return issues
  }),
)

export type JevPortfolio = typeof JevPortfolioSchema.Type
export type JevManagedPortfolio = Extract<JevPortfolio, { readonly purpose: JevPurpose.Manage }>

export const jevManagedExitPlan = (
  portfolio: JevManagedPortfolio,
  symbol?: string,
): Result.Result<FundedEntryExitPlan, JevContractError> => {
  const targetSymbol =
    symbol ??
    portfolio.brokerState.positions.find(
      ({ symbol: heldSymbol, quantityAtoms }) =>
        BigInt(quantityAtoms) !== 0n && portfolio.exitPolicy.plans[heldSymbol] !== undefined,
    )?.symbol
  const plan = targetSymbol === undefined ? undefined : portfolio.exitPolicy.plans[targetSymbol]
  return plan === undefined
    ? Result.fail(new JevContractError({ message: 'Held position has no immutable strategy exit plan' }))
    : Result.succeed(plan)
}

export interface JevPositionStoreShape {
  readonly read: (input: {
    readonly cycleId: string
    readonly entryDecisionHash: string
    readonly brokerState: ReconciledBrokerState
    readonly managedSymbol?: string
  }) => Effect.Effect<JevManagedPortfolio, OperationalError>
}

export class JevPositionStore extends Context.Service<JevPositionStore, JevPositionStoreShape>()(
  '@proompteng/bayn/jev/PositionStore',
) {}

const ownedPortfolioFlag = createInternalFlag('bayn.jev.ownedPortfolio')

export const isOwnedJevPortfolio = (portfolio: JevPortfolio) => ownedPortfolioFlag.has(portfolio)

export const decodeJevPortfolio = (input: unknown) =>
  Schema.decodeUnknownResult(
    JevPortfolioSchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Jev position context is invalid', cause })),
    Result.map((portfolio) => {
      ownedPortfolioFlag.mark(portfolio)
      return freezeEvidence(portfolio)
    }),
  )

export const jevPortfolioCandidates = (portfolio: JevPortfolio, candidates: readonly string[]): readonly string[] =>
  portfolio.purpose === JevPurpose.Entry
    ? candidates
    : portfolio.brokerState.positions
        .filter(
          (position) =>
            BigInt(position.quantityAtoms) !== 0n && portfolio.exitPolicy.plans[position.symbol] !== undefined,
        )
        .map((position) => position.symbol)
        .sort()
