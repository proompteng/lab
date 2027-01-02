import { Result } from 'effect'

import { executionIntentSchemaVersion, OrderSide, OrderStatus, RiskOutcome } from '../execution/contracts'
import { matchesProtectionCloseBook, protectionCloseReducesPosition } from '../execution/protection-close-basis'
import { isJevProtocolV62OrNewer } from '../jev/protocol-features'
import { computeV62BrokerRestingExpiresAt, computeV62PreSubmitApprovalExpiresAt } from '../jev/v62-risk-policy'
import { ceilDiv } from '../strategy/execution-model/fixed-point'
import { utcInstantFromEpochMillis } from '../time'
import { absolute, accountLossMicros, divideAwayFromZero, divideUp, positiveDifference } from './account-protection'
import {
  BASIS_POINTS,
  QUANTITY_SCALE,
  computeRiskMetricsFailure,
  entryQuoteExpiresAtMillis,
  type Policy,
  type RiskEvaluationFailure,
} from './limits'
import type { RiskIntent, State } from './schemas'

export const instant = (value: string): number => Date.parse(value)

const isUnresolved = (status: OrderStatus): boolean =>
  status === OrderStatus.New || status === OrderStatus.PartiallyFilled || status === OrderStatus.Pending

export interface ParsedPositionFacts {
  readonly symbol: string
  readonly quantityAtoms: bigint
  readonly marketValueMicros: bigint
}

export interface RiskFacts {
  readonly intent: RiskIntent
  readonly state: State
  readonly policy: Policy
  readonly proposedPositions: State['positions']
  readonly positions: ReadonlyArray<ParsedPositionFacts>
  readonly evaluatedAt: number
  readonly intentCreatedAt: number
  readonly marketDataObservedAt: number
  readonly submissionOpenAt: number
  readonly submissionCutoffAt: number
  readonly referencePriceMicros: bigint
  readonly expectedExecutionPriceMicros: bigint
  readonly intentQuantityAtoms: bigint
  readonly intentNotionalLimitMicros: bigint
  readonly accountEquityMicros: bigint
  readonly accountBuyingPowerMicros: bigint
  readonly reservedBuyingPowerMicros: bigint
  readonly priorDailyTradedNotionalMicros: bigint
  readonly dayStartEquityMicros: bigint
  readonly peakEquityMicros: bigint
  readonly maxOrderNotionalMicros: bigint
  readonly maxSymbolExposureMicros: bigint
  readonly maxGrossExposureMicros: bigint
  readonly maxNetExposureMicros: bigint
  readonly maxDailyTradedNotionalMicros: bigint | null
  readonly maxDailyLossMicros: bigint
  readonly maxDrawdownMicros: bigint
  readonly maxAdverseSlippageBps: bigint
}

export interface DerivedRiskMetrics {
  readonly validProtectionClose: boolean
  readonly orderNotionalMicros: bigint
  readonly currentSymbolQuantityAtoms: bigint
  readonly currentSymbolExposureMagnitudeMicros: bigint
  readonly currentGrossExposureMicros: bigint
  readonly currentNetExposureMagnitudeMicros: bigint
  readonly postTradeSymbolQuantityAtoms: bigint
  readonly postTradeSymbolExposureMicros: bigint
  readonly postTradeSymbolExposureMagnitudeMicros: bigint
  readonly postTradeGrossExposureMicros: bigint
  readonly postTradeNetExposureMicros: bigint
  readonly postTradeNetExposureMagnitudeMicros: bigint
  readonly aggregateBuyingPowerMicros: bigint
  readonly dailyTradedNotionalMicros: bigint
  readonly dailyLossMicros: bigint
  readonly drawdownMicros: bigint
  readonly adverseSlippageBps: bigint
  readonly unresolvedOrderCount: number
  readonly oldestBrokerStateAt: number
  readonly brokerFreshUntil: number
  readonly marketFreshUntil: number
}

export const parseRiskFacts = (
  intent: RiskIntent,
  state: State,
  policy: Policy,
  proposedPositions: State['positions'],
): RiskFacts => ({
  intent,
  state,
  policy,
  proposedPositions,
  positions: proposedPositions.map((position) => ({
    symbol: position.symbol,
    quantityAtoms: BigInt(position.quantityAtoms),
    marketValueMicros: BigInt(position.marketValueMicros),
  })),
  evaluatedAt: instant(state.evaluatedAt),
  intentCreatedAt: instant(intent.createdAt),
  marketDataObservedAt: instant(state.marketDataObservedAt),
  submissionOpenAt: instant(state.executionSession.submissionOpenAt),
  submissionCutoffAt: instant(state.executionSession.submissionCutoffAt),
  referencePriceMicros: BigInt(state.referencePriceMicros),
  expectedExecutionPriceMicros: BigInt(state.expectedExecutionPriceMicros),
  intentQuantityAtoms: BigInt(intent.quantityAtoms),
  intentNotionalLimitMicros: BigInt(intent.notionalLimitMicros),
  accountEquityMicros: BigInt(state.account.equityMicros),
  accountBuyingPowerMicros: BigInt(state.account.buyingPowerMicros),
  reservedBuyingPowerMicros: BigInt(state.reservedBuyingPowerMicros),
  priorDailyTradedNotionalMicros: BigInt(state.dailyTradedNotionalMicros),
  dayStartEquityMicros: BigInt(state.dayStartEquityMicros),
  peakEquityMicros: BigInt(state.peakEquityMicros),
  maxOrderNotionalMicros: BigInt(policy.maxOrderNotionalMicros),
  maxSymbolExposureMicros: BigInt(policy.maxSymbolExposureMicros),
  maxGrossExposureMicros: BigInt(policy.maxGrossExposureMicros),
  maxNetExposureMicros: BigInt(policy.maxNetExposureMicros),
  maxDailyTradedNotionalMicros:
    policy.maxDailyTradedNotionalMicros === null ? null : BigInt(policy.maxDailyTradedNotionalMicros),
  maxDailyLossMicros: BigInt(policy.maxDailyLossMicros),
  maxDrawdownMicros: BigInt(policy.maxDrawdownMicros),
  maxAdverseSlippageBps: BigInt(policy.maxAdverseSlippageBps),
})

export const deriveRiskMetrics = (facts: RiskFacts): Result.Result<DerivedRiskMetrics, RiskEvaluationFailure> => {
  const orderNotional = ceilDiv(facts.intentQuantityAtoms * facts.expectedExecutionPriceMicros, QUANTITY_SCALE)
  if (Result.isFailure(orderNotional)) {
    return Result.fail(
      computeRiskMetricsFailure(
        'order-notional',
        'risk order notional could not be computed from decoded execution terms',
        { intentId: facts.intent.intentId },
        orderNotional.failure,
      ),
    )
  }
  const orderNotionalMicros = orderNotional.success
  const direction = facts.intent.side === OrderSide.Buy ? 1n : -1n
  const currentSymbolQuantityAtoms = facts.positions
    .filter((position) => position.symbol === facts.intent.symbol)
    .reduce((total, position) => total + position.quantityAtoms, 0n)
  const postTradeSymbolQuantityAtoms = currentSymbolQuantityAtoms + direction * facts.intentQuantityAtoms
  const currentSymbolExposureNumerator = currentSymbolQuantityAtoms * facts.referencePriceMicros
  const currentSymbolExposureMagnitudeMicros = divideUp(absolute(currentSymbolExposureNumerator), QUANTITY_SCALE)
  const postTradeSymbolExposureNumerator = postTradeSymbolQuantityAtoms * facts.referencePriceMicros
  const postTradeSymbolExposureMicros = divideAwayFromZero(postTradeSymbolExposureNumerator, QUANTITY_SCALE)
  const postTradeSymbolExposureMagnitudeMicros = divideUp(absolute(postTradeSymbolExposureNumerator), QUANTITY_SCALE)
  const otherGrossExposureMicros = facts.positions
    .filter((position) => position.symbol !== facts.intent.symbol)
    .reduce((total, position) => total + absolute(position.marketValueMicros), 0n)
  const otherNetExposureMicros = facts.positions
    .filter((position) => position.symbol !== facts.intent.symbol)
    .reduce((total, position) => total + position.marketValueMicros, 0n)
  const currentGrossExposureMicros = otherGrossExposureMicros + currentSymbolExposureMagnitudeMicros
  const currentNetExposureNumerator = otherNetExposureMicros * QUANTITY_SCALE + currentSymbolExposureNumerator
  const currentNetExposureMagnitudeMicros = divideUp(absolute(currentNetExposureNumerator), QUANTITY_SCALE)
  const postTradeGrossExposureMicros = otherGrossExposureMicros + postTradeSymbolExposureMagnitudeMicros
  const postTradeNetExposureNumerator = otherNetExposureMicros * QUANTITY_SCALE + postTradeSymbolExposureNumerator
  const postTradeNetExposureMicros = divideAwayFromZero(postTradeNetExposureNumerator, QUANTITY_SCALE)
  const postTradeNetExposureMagnitudeMicros = divideUp(absolute(postTradeNetExposureNumerator), QUANTITY_SCALE)
  const aggregateBuyingPowerMicros =
    facts.reservedBuyingPowerMicros +
    (facts.intent.protection?._tag === 'EquityShortBracket'
      ? (orderNotionalMicros * 3n + 1n) / 2n
      : facts.intent.side === OrderSide.Buy
        ? orderNotionalMicros
        : 0n)
  const dailyTradedNotionalMicros = facts.priorDailyTradedNotionalMicros + orderNotionalMicros
  const { dailyLossMicros, drawdownMicros } = accountLossMicros(facts)
  const adversePriceDifference =
    facts.intent.side === OrderSide.Buy
      ? positiveDifference(facts.expectedExecutionPriceMicros, facts.referencePriceMicros)
      : positiveDifference(facts.referencePriceMicros, facts.expectedExecutionPriceMicros)
  const adverseSlippageBps = divideUp(adversePriceDifference * BASIS_POINTS, facts.referencePriceMicros)
  const protectionClose = facts.state.protectionClose
  const validProtectionClose =
    protectionClose !== undefined &&
    facts.state.closeOnly === true &&
    facts.intent.schemaVersion === executionIntentSchemaVersion &&
    facts.intent.strategyName === 'jev' &&
    matchesProtectionCloseBook(
      protectionClose,
      facts.state,
      facts.intent.cycleId,
      facts.state.evaluatedAt,
      facts.policy.maxBrokerStateAgeMs,
    ) &&
    protectionCloseReducesPosition(protectionClose, facts.intent)
  const unresolvedOrderCount = facts.state.orders.filter(
    (order) =>
      isUnresolved(order.status) && (!validProtectionClose || order.intentId !== protectionClose.protectionIntentId),
  ).length
  const oldestBrokerStateAt = Math.min(
    instant(facts.state.account.observedAt),
    instant(facts.state.positionsObservedAt),
    instant(facts.state.ordersObservedAt),
    ...facts.state.orders.map((order) => instant(order.observedAt)),
    instant(facts.state.reconciliation.reconciledAt),
    instant(facts.state.authorityObservedAt),
  )

  return Result.succeed({
    validProtectionClose,
    orderNotionalMicros,
    currentSymbolQuantityAtoms,
    currentSymbolExposureMagnitudeMicros,
    currentGrossExposureMicros,
    currentNetExposureMagnitudeMicros,
    postTradeSymbolQuantityAtoms,
    postTradeSymbolExposureMicros,
    postTradeSymbolExposureMagnitudeMicros,
    postTradeGrossExposureMicros,
    postTradeNetExposureMicros,
    postTradeNetExposureMagnitudeMicros,
    aggregateBuyingPowerMicros,
    dailyTradedNotionalMicros,
    dailyLossMicros,
    drawdownMicros,
    adverseSlippageBps,
    unresolvedOrderCount,
    oldestBrokerStateAt,
    brokerFreshUntil: oldestBrokerStateAt + facts.policy.maxBrokerStateAgeMs,
    marketFreshUntil: Math.min(
      facts.marketDataObservedAt + facts.policy.maxMarketDataAgeMs,
      facts.state.closeOnly !== true && facts.state.entryQuote !== undefined
        ? entryQuoteExpiresAtMillis(facts.state.entryQuote)
        : Number.POSITIVE_INFINITY,
    ),
  })
}

export const isPositionReducingCloseOrder = (facts: RiskFacts): boolean => {
  if (facts.state.closeOnly !== true) return false
  const currentQuantity =
    facts.positions.find((position) => position.symbol === facts.intent.symbol)?.quantityAtoms ?? 0n
  const postTradeQuantity =
    currentQuantity + (facts.intent.side === OrderSide.Buy ? facts.intentQuantityAtoms : -facts.intentQuantityAtoms)
  return currentQuantity > 0n
    ? facts.intent.side === OrderSide.Sell && postTradeQuantity >= 0n && postTradeQuantity < currentQuantity
    : currentQuantity < 0n
      ? facts.intent.side === OrderSide.Buy && postTradeQuantity <= 0n && postTradeQuantity > currentQuantity
      : false
}

export const isStrictlyExposureReducingClose = (facts: RiskFacts, metrics: DerivedRiskMetrics): boolean =>
  isPositionReducingCloseOrder(facts) &&
  metrics.postTradeSymbolExposureMagnitudeMicros < metrics.currentSymbolExposureMagnitudeMicros &&
  metrics.postTradeGrossExposureMicros <= metrics.currentGrossExposureMicros

export const deriveRiskExpiry = (
  facts: RiskFacts,
  metrics: DerivedRiskMetrics,
  outcome: RiskOutcome,
  options?: { readonly protocolSchemaVersion?: string },
): string => {
  const submissionExpiry =
    facts.state.closeOnly === true && facts.state.closeOnlyExpiresAt !== undefined
      ? instant(facts.state.closeOnlyExpiresAt)
      : facts.submissionCutoffAt
  const baseApprovalExpiry = Math.min(
    facts.evaluatedAt + facts.policy.decisionTtlMs,
    facts.intentCreatedAt + facts.policy.maxIntentAgeMs,
    metrics.brokerFreshUntil,
    metrics.marketFreshUntil,
    submissionExpiry,
  )
  const isV62EntryApproval =
    outcome === RiskOutcome.Approved &&
    facts.state.closeOnly !== true &&
    options?.protocolSchemaVersion !== undefined &&
    isJevProtocolV62OrNewer(options.protocolSchemaVersion)
  if (isV62EntryApproval) {
    return computeV62PreSubmitApprovalExpiresAt({
      evaluatedAt: facts.state.evaluatedAt,
      quoteExpiresAt: utcInstantFromEpochMillis(baseApprovalExpiry),
      submissionCutoffAt: utcInstantFromEpochMillis(submissionExpiry),
    })
  }
  const ordinaryBlockedExpiry = facts.evaluatedAt + Math.min(1_000, facts.policy.decisionTtlMs)
  const blockedExpiry =
    facts.evaluatedAt < submissionExpiry ? Math.min(ordinaryBlockedExpiry, submissionExpiry) : ordinaryBlockedExpiry
  return utcInstantFromEpochMillis(outcome === RiskOutcome.Approved ? baseApprovalExpiry : blockedExpiry)
}

export const deriveV62BrokerRestingExpiry = (input: {
  readonly acceptedAt: string
  readonly submissionCutoffAt: string
  readonly rolloverAt?: string
  readonly restingTtlMs?: number
}): string => computeV62BrokerRestingExpiresAt(input)
