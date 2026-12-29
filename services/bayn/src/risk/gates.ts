import {
  AccountStatus,
  Authority,
  IntentState,
  KillState,
  OrderSide,
  OrderType,
  ReconciliationStatus,
  isEquityShortProtection,
  submittedBrokerOrderCount,
} from '../execution/contracts'
import { equityShortIsEligible } from '../execution/equity-short'
import { legacyExecutionAuthorityToken, legacyObserveAuthorityToken } from '../execution/legacy-wire'
import { utcInstantFromEpochMillis } from '../time'
import {
  instant,
  isPositionReducingCloseOrder,
  isStrictlyExposureReducingClose,
  type DerivedRiskMetrics,
  type RiskFacts,
} from './exposure'
import { Gate, makeGate, type GateResult } from './limits'

const buildIntentContractGates = (facts: RiskFacts): readonly GateResult[] => {
  const { intent, policy, state } = facts
  const closeOnlyPositionReduction = state.closeOnly === true && isPositionReducingCloseOrder(facts)
  return [
    makeGate(Gate.IntentState, intent.state === IntentState.Planned, intent.state, 'PLANNED'),
    makeGate(
      Gate.IntentTime,
      facts.intentCreatedAt >= facts.submissionOpenAt && facts.intentCreatedAt <= facts.evaluatedAt,
      intent.createdAt,
      `[${state.executionSession.submissionOpenAt},${state.evaluatedAt}]`,
    ),
    makeGate(
      Gate.IntentFreshness,
      facts.evaluatedAt < facts.intentCreatedAt + policy.maxIntentAgeMs,
      facts.evaluatedAt - facts.intentCreatedAt,
      `<${policy.maxIntentAgeMs}`,
    ),
    makeGate(
      Gate.Account,
      intent.accountId === policy.accountId && state.account.accountId === policy.accountId,
      `${intent.accountId}:${state.account.accountId}`,
      policy.accountId,
    ),
    makeGate(
      Gate.AccountStatus,
      state.account.status === AccountStatus.Active,
      state.account.status,
      AccountStatus.Active,
    ),
    makeGate(
      Gate.Equity,
      facts.accountEquityMicros > 0n || closeOnlyPositionReduction,
      state.account.equityMicros,
      facts.accountEquityMicros > 0n ? '>0' : 'STRICTLY_EXPOSURE_REDUCING_CLOSE',
    ),
    makeGate(
      Gate.Symbol,
      policy.allowedSymbols.includes(intent.symbol) || closeOnlyPositionReduction,
      intent.symbol,
      closeOnlyPositionReduction
        ? `${policy.allowedSymbols.join(',')}|RECONCILED_CLOSE_ONLY`
        : policy.allowedSymbols.join(','),
    ),
    makeGate(Gate.MarketDataSymbol, state.marketDataSymbol === intent.symbol, state.marketDataSymbol, intent.symbol),
    makeGate(
      Gate.OrderType,
      policy.allowedOrderTypes.includes(intent.orderType),
      intent.orderType,
      policy.allowedOrderTypes.join(','),
    ),
    makeGate(
      Gate.TimeInForce,
      policy.allowedTimeInForce.includes(intent.timeInForce),
      intent.timeInForce,
      policy.allowedTimeInForce.join(','),
    ),
  ]
}

const buildAuthorityAndStateGates = (
  facts: RiskFacts,
  metrics: DerivedRiskMetrics,
  reconciledHash: string,
): readonly GateResult[] => {
  const { intent, policy, state } = facts
  const closeOnly = state.closeOnly === true
  const positionReducingClose = isPositionReducingCloseOrder(facts)
  return [
    makeGate(
      Gate.Authority,
      state.authority.maximum === Authority.Execution &&
        (closeOnly || state.authority.effective === Authority.Execution),
      `${state.authority.maximum}:${state.authority.effective}`,
      closeOnly
        ? `${legacyExecutionAuthorityToken}:(${legacyExecutionAuthorityToken}|${legacyObserveAuthorityToken})`
        : `${legacyExecutionAuthorityToken}:${legacyExecutionAuthorityToken}`,
    ),
    makeGate(
      Gate.Kill,
      state.authority.kill === KillState.Clear || (positionReducingClose && state.authority.kill === KillState.Active),
      state.authority.kill,
      closeOnly ? 'CLEAR|ACTIVE_FOR_POSITION_CLOSE' : 'CLEAR',
    ),
    makeGate(
      Gate.Reconciliation,
      state.reconciliation.status === ReconciliationStatus.Exact &&
        state.reconciliation.expectedHash === reconciledHash &&
        state.reconciliation.observedHash === reconciledHash &&
        (state.protectionClose === undefined || metrics.validProtectionClose),
      `${state.reconciliation.status}:${state.reconciliation.expectedHash}:${state.reconciliation.observedHash}`,
      `${ReconciliationStatus.Exact}:${reconciledHash}:${reconciledHash}`,
    ),
    makeGate(
      Gate.BrokerStateFreshness,
      facts.evaluatedAt < metrics.brokerFreshUntil,
      facts.evaluatedAt - metrics.oldestBrokerStateAt,
      `<${policy.maxBrokerStateAgeMs}`,
    ),
    makeGate(
      Gate.MarketDataFreshness,
      facts.evaluatedAt < metrics.marketFreshUntil,
      !closeOnly && state.entryQuote !== undefined ? state.evaluatedAt : facts.evaluatedAt - facts.marketDataObservedAt,
      !closeOnly && state.entryQuote !== undefined
        ? `<${utcInstantFromEpochMillis(metrics.marketFreshUntil)}`
        : `<${policy.maxMarketDataAgeMs}`,
    ),
    makeGate(
      Gate.Session,
      closeOnly
        ? facts.state.closeOnlyExpiresAt !== undefined && facts.evaluatedAt < instant(facts.state.closeOnlyExpiresAt)
        : facts.evaluatedAt >= facts.submissionOpenAt && facts.evaluatedAt < facts.submissionCutoffAt,
      state.evaluatedAt,
      closeOnly
        ? `<${state.closeOnlyExpiresAt ?? state.executionSession.submissionCutoffAt}`
        : `[${state.executionSession.submissionOpenAt},${state.executionSession.submissionCutoffAt})`,
    ),
    makeGate(Gate.UnknownMutations, state.unknownMutationCount === 0, state.unknownMutationCount, 0),
    makeGate(
      Gate.UnresolvedOrders,
      metrics.unresolvedOrderCount + submittedBrokerOrderCount(intent.protection) <= policy.maxOpenOrders,
      metrics.unresolvedOrderCount + submittedBrokerOrderCount(intent.protection),
      `<=${policy.maxOpenOrders}`,
    ),
  ]
}

const buildOrderLimitGates = (facts: RiskFacts, metrics: DerivedRiskMetrics): readonly GateResult[] => {
  const { intent, policy, state } = facts
  const exposureReducingClose = isStrictlyExposureReducingClose(facts, metrics)
  const proceedsFloor =
    intent.side === OrderSide.Sell && (intent.orderType === OrderType.Limit || intent.orderType === OrderType.StopLimit)
  return [
    makeGate(
      Gate.IntentNotional,
      proceedsFloor
        ? metrics.orderNotionalMicros >= facts.intentNotionalLimitMicros
        : metrics.orderNotionalMicros <= facts.intentNotionalLimitMicros,
      metrics.orderNotionalMicros,
      `${proceedsFloor ? '>=' : '<='}${intent.notionalLimitMicros}`,
    ),
    makeGate(
      Gate.OrderNotional,
      exposureReducingClose || metrics.orderNotionalMicros <= facts.maxOrderNotionalMicros,
      metrics.orderNotionalMicros,
      facts.state.closeOnly === true
        ? `<=${policy.maxOrderNotionalMicros}|STRICTLY_EXPOSURE_REDUCING_CLOSE`
        : `<=${policy.maxOrderNotionalMicros}`,
    ),
    makeGate(
      Gate.BuyingPower,
      exposureReducingClose || metrics.aggregateBuyingPowerMicros <= facts.accountBuyingPowerMicros,
      metrics.aggregateBuyingPowerMicros,
      facts.state.closeOnly === true
        ? `<=${state.account.buyingPowerMicros}|STRICTLY_EXPOSURE_REDUCING_CLOSE`
        : `<=${state.account.buyingPowerMicros}`,
    ),
    makeGate(
      Gate.AdverseSlippage,
      metrics.adverseSlippageBps <= facts.maxAdverseSlippageBps,
      metrics.adverseSlippageBps,
      `<=${policy.maxAdverseSlippageBps}`,
    ),
  ]
}

const buildExposureGates = (facts: RiskFacts, metrics: DerivedRiskMetrics): readonly GateResult[] => {
  const { policy } = facts
  const exposureReducingClose = isStrictlyExposureReducingClose(facts, metrics)
  const permittedShort =
    facts.intent.protection?._tag === 'EquityShortBracket' &&
    facts.intent.side === OrderSide.Sell &&
    metrics.currentSymbolQuantityAtoms === 0n &&
    metrics.postTradeSymbolQuantityAtoms < 0n &&
    equityShortIsEligible(
      facts.state.equityShortEligibility,
      facts.intent.accountId,
      facts.intent.symbol,
      facts.state.evaluatedAt,
      Math.min(15_000, policy.maxBrokerStateAgeMs),
    )
  return [
    makeGate(
      Gate.LongOnly,
      exposureReducingClose ||
        permittedShort ||
        (metrics.currentSymbolQuantityAtoms >= 0n &&
          metrics.postTradeSymbolQuantityAtoms >= 0n &&
          !isEquityShortProtection(facts.intent.protection)),
      `${metrics.currentSymbolQuantityAtoms}:${metrics.postTradeSymbolQuantityAtoms}`,
      permittedShort ? 'FLAT_TO_ELIGIBLE_EQUITY_SHORT' : '>=0:>=0',
    ),
    makeGate(
      Gate.SymbolExposure,
      exposureReducingClose || metrics.postTradeSymbolExposureMagnitudeMicros <= facts.maxSymbolExposureMicros,
      metrics.postTradeSymbolExposureMagnitudeMicros,
      facts.state.closeOnly === true
        ? `<=${policy.maxSymbolExposureMicros}|STRICTLY_EXPOSURE_REDUCING_CLOSE`
        : `<=${policy.maxSymbolExposureMicros}`,
    ),
    makeGate(
      Gate.GrossExposure,
      exposureReducingClose || metrics.postTradeGrossExposureMicros <= facts.maxGrossExposureMicros,
      metrics.postTradeGrossExposureMicros,
      facts.state.closeOnly === true
        ? `<=${policy.maxGrossExposureMicros}|STRICTLY_EXPOSURE_REDUCING_CLOSE`
        : `<=${policy.maxGrossExposureMicros}`,
    ),
    makeGate(
      Gate.NetExposure,
      exposureReducingClose || metrics.postTradeNetExposureMagnitudeMicros <= facts.maxNetExposureMicros,
      metrics.postTradeNetExposureMagnitudeMicros,
      facts.state.closeOnly === true
        ? `<=${policy.maxNetExposureMicros}|STRICTLY_EXPOSURE_REDUCING_CLOSE`
        : `<=${policy.maxNetExposureMicros}`,
    ),
  ]
}

const buildCumulativeRiskGates = (facts: RiskFacts, metrics: DerivedRiskMetrics): readonly GateResult[] => {
  const { policy } = facts
  const exposureReducingClose = isStrictlyExposureReducingClose(facts, metrics)
  return [
    makeGate(
      Gate.DailyTradedNotional,
      exposureReducingClose ||
        facts.maxDailyTradedNotionalMicros === null ||
        metrics.dailyTradedNotionalMicros <= facts.maxDailyTradedNotionalMicros,
      metrics.dailyTradedNotionalMicros,
      facts.maxDailyTradedNotionalMicros === null
        ? 'UNLIMITED'
        : facts.state.closeOnly === true
          ? `<=${policy.maxDailyTradedNotionalMicros}|STRICTLY_EXPOSURE_REDUCING_CLOSE`
          : `<=${policy.maxDailyTradedNotionalMicros}`,
    ),
    makeGate(
      Gate.DailyLoss,
      exposureReducingClose || metrics.dailyLossMicros <= facts.maxDailyLossMicros,
      metrics.dailyLossMicros,
      facts.state.closeOnly === true
        ? `<=${policy.maxDailyLossMicros}|STRICTLY_EXPOSURE_REDUCING_CLOSE`
        : `<=${policy.maxDailyLossMicros}`,
    ),
    makeGate(
      Gate.Drawdown,
      exposureReducingClose || metrics.drawdownMicros <= facts.maxDrawdownMicros,
      metrics.drawdownMicros,
      facts.state.closeOnly === true
        ? `<=${policy.maxDrawdownMicros}|STRICTLY_EXPOSURE_REDUCING_CLOSE`
        : `<=${policy.maxDrawdownMicros}`,
    ),
  ]
}

export const buildRiskGates = (
  facts: RiskFacts,
  metrics: DerivedRiskMetrics,
  reconciledHash: string,
): ReadonlyArray<GateResult> => [
  ...buildIntentContractGates(facts),
  ...buildAuthorityAndStateGates(facts, metrics, reconciledHash),
  ...buildOrderLimitGates(facts, metrics),
  ...buildExposureGates(facts, metrics),
  ...buildCumulativeRiskGates(facts, metrics),
]
