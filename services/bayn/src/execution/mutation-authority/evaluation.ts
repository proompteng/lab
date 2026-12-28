import { Result } from 'effect'

import { MarketKind, instrumentMarket } from '../../instruments'
import { isJevProtocolV52OrNewer } from '../../jev/protocol-features'
import { portfolioRiskPolicyForProtocol } from '../../jev/v47-equity-policy'
import type { ExecutionCapitalLimits, MutationExecutionAuthority } from '../authority'
import { OrderSide as IntentOrderSide, isBracketProtection, submittedBrokerOrderCount, type Intent } from '../contracts'
import { validateBracketRisk } from './bracket-risk'
import { validateIntentAuthorityBinding, validateSnapshotBindings } from './binding'
import type { ExecutionCapitalLimitContext, ExecutionCapitalLimitFailure, ExecutionCapitalSnapshot } from './types'
import {
  absolute,
  emptyPendingSymbolExposure,
  maximumAbsoluteExposureAcrossPendingFills,
  ocoOrderGroupKey,
  signedIntentNotional,
  sumGroupedWorstCase,
  symbolQuantityEnvelopeAfterPendingOrders,
  validatePendingSellCoverage,
  type PendingSymbolExposure,
} from './order-pricing'

export const validateExecutionCapitalLimits = (
  authority: MutationExecutionAuthority,
  limits: ExecutionCapitalLimits,
  intent: Intent,
  snapshot: ExecutionCapitalSnapshot,
  proposedExposureNotional: bigint,
  proposedOrderNotional: bigint,
  openOrderNotionals: ReadonlyMap<string, bigint>,
  context: ExecutionCapitalLimitContext,
): Result.Result<void, ExecutionCapitalLimitFailure> => {
  const binding = validateIntentAuthorityBinding(authority, intent)
  if (Result.isFailure(binding)) return Result.fail(binding.failure)
  const snapshotBinding = validateSnapshotBindings(authority, snapshot)
  if (Result.isFailure(snapshotBinding)) return Result.fail(snapshotBinding.failure)
  const pendingSellCoverage = validatePendingSellCoverage(snapshot)
  if (Result.isFailure(pendingSellCoverage)) return Result.fail(pendingSellCoverage.failure)

  const prospectiveOrderCount = snapshot.openOrders.length + submittedBrokerOrderCount(intent.protection)
  if (prospectiveOrderCount > limits.maxOpenOrders) {
    return Result.fail({
      _tag: 'OpenOrderLimitExceeded',
      limit: limits.maxOpenOrders,
      observed: prospectiveOrderCount,
    })
  }

  const currentBySymbol = new Map<string, bigint>()
  for (const position of snapshot.positions) {
    currentBySymbol.set(
      position.symbol,
      (currentBySymbol.get(position.symbol) ?? 0n) + BigInt(position.marketValueMicros),
    )
  }
  const pendingEntriesBySymbol = new Map<
    string,
    {
      readonly buys: { readonly group: string | undefined; readonly amount: bigint }[]
      readonly sells: { readonly group: string | undefined; readonly amount: bigint }[]
    }
  >()
  for (const order of snapshot.openOrders) {
    const notional = openOrderNotionals.get(order.brokerOrderId)
    if (notional === undefined) {
      return Result.fail({
        _tag: 'OpenOrderNotionalUnavailable',
        brokerOrderId: order.brokerOrderId,
        symbol: order.symbol,
      })
    }
    const bucket = pendingEntriesBySymbol.get(order.symbol) ?? { buys: [], sells: [] }
    const entry = { group: ocoOrderGroupKey(order), amount: absolute(notional) }
    if (notional > 0n) bucket.buys.push(entry)
    else bucket.sells.push(entry)
    pendingEntriesBySymbol.set(order.symbol, bucket)
  }
  const pendingBySymbol = new Map<string, PendingSymbolExposure>()
  for (const [symbol, bucket] of pendingEntriesBySymbol) {
    pendingBySymbol.set(symbol, {
      buyMicros: sumGroupedWorstCase(bucket.buys),
      sellMicros: sumGroupedWorstCase(bucket.sells),
    })
  }

  const quantityEnvelope = symbolQuantityEnvelopeAfterPendingOrders(intent, snapshot)
  if (Result.isFailure(quantityEnvelope)) return Result.fail(quantityEnvelope.failure)
  const currentQuantityAtoms = snapshot.positions
    .filter((position) => position.symbol === intent.symbol)
    .reduce((total, position) => total + BigInt(position.quantityAtoms), 0n)
  const symbolValue = currentBySymbol.get(intent.symbol) ?? 0n
  const pendingForIntent = pendingBySymbol.get(intent.symbol) ?? emptyPendingSymbolExposure
  const proposedSignedNotional = signedIntentNotional(intent, proposedExposureNotional)
  // Price both ends of the fill envelope at the same broker mark, rounding up.
  // The independent order ceiling still uses the executable price below.
  const symbolExposure = (after: boolean) => {
    if (!context.closeOnly || currentQuantityAtoms === 0n)
      return maximumAbsoluteExposureAcrossPendingFills(
        symbolValue,
        pendingForIntent,
        after ? proposedSignedNotional : 0n,
      )
    const envelope = quantityEnvelope.success
    const lower = absolute(after ? envelope.afterIntentMinimumMicros : envelope.beforeIntentMinimumMicros)
    const upper = absolute(after ? envelope.afterIntentMaximumMicros : envelope.beforeIntentMaximumMicros)
    const held = absolute(currentQuantityAtoms)
    return (absolute(symbolValue) * (lower > upper ? lower : upper) + held - 1n) / held
  }
  const currentSymbol = symbolExposure(false)
  const projectedSymbol = symbolExposure(true)
  let otherGross = 0n
  for (const symbol of new Set([...currentBySymbol.keys(), ...pendingBySymbol.keys()])) {
    if (symbol === intent.symbol) continue
    otherGross += maximumAbsoluteExposureAcrossPendingFills(
      currentBySymbol.get(symbol) ?? 0n,
      pendingBySymbol.get(symbol) ?? emptyPendingSymbolExposure,
      0n,
    )
  }
  const currentGross = otherGross + currentSymbol
  const projectedGross = otherGross + projectedSymbol
  const currentNet = [...currentBySymbol.values()].reduce((total, notional) => total + notional, 0n)
  const pendingNetExposure = [...pendingBySymbol.values()].reduce(
    (total, pending) => ({
      buyMicros: total.buyMicros + pending.buyMicros,
      sellMicros: total.sellMicros + pending.sellMicros,
    }),
    emptyPendingSymbolExposure,
  )
  const currentNetExposure = maximumAbsoluteExposureAcrossPendingFills(currentNet, pendingNetExposure, 0n)
  const projectedNetExposure = maximumAbsoluteExposureAcrossPendingFills(
    currentNet,
    pendingNetExposure,
    proposedSignedNotional,
  )
  const projectedQuantityAtoms =
    currentQuantityAtoms +
    (intent.side === IntentOrderSide.Buy ? BigInt(intent.quantityAtoms) : -BigInt(intent.quantityAtoms))
  const strictlyReducingClose =
    context.closeOnly &&
    !isBracketProtection(intent.protection) &&
    currentQuantityAtoms * symbolValue > 0n &&
    (intent.side === IntentOrderSide.Sell
      ? quantityEnvelope.success.beforeIntentMinimumMicros > 0n &&
        quantityEnvelope.success.afterIntentMinimumMicros >= 0n &&
        quantityEnvelope.success.afterIntentMaximumMicros < quantityEnvelope.success.beforeIntentMaximumMicros
      : quantityEnvelope.success.beforeIntentMaximumMicros < 0n &&
        quantityEnvelope.success.afterIntentMaximumMicros <= 0n &&
        quantityEnvelope.success.afterIntentMinimumMicros > quantityEnvelope.success.beforeIntentMinimumMicros) &&
    projectedSymbol < currentSymbol
  const exposureReducingClose = strictlyReducingClose && projectedGross < currentGross

  if (context.closeOnly && !strictlyReducingClose) {
    return Result.fail({
      _tag: 'CloseOnlyOrderNotReducing',
      symbol: intent.symbol,
      side: intent.side,
      currentQuantityAtoms: currentQuantityAtoms.toString(),
      projectedQuantityAtoms: projectedQuantityAtoms.toString(),
    })
  }

  const enforcedOrderLimit = exposureReducingClose
    ? context.hardCloseLimits?.maxOrderNotionalMicros
    : limits.maxOrderNotionalMicros
  if (enforcedOrderLimit !== undefined && proposedOrderNotional > BigInt(enforcedOrderLimit)) {
    return Result.fail({
      _tag: 'OrderNotionalLimitExceeded',
      limitMicros: enforcedOrderLimit,
      proposedMicros: proposedOrderNotional.toString(),
    })
  }
  if (
    !strictlyReducingClose &&
    intent.side === IntentOrderSide.Buy &&
    proposedOrderNotional > BigInt(snapshot.account.buyingPowerMicros)
  ) {
    return Result.fail({
      _tag: 'BuyingPowerExceeded',
      availableMicros: snapshot.account.buyingPowerMicros,
      proposedMicros: proposedOrderNotional.toString(),
    })
  }
  const openingShort =
    intent.protection?._tag === 'EquityShortBracket' &&
    !context.closeOnly &&
    intent.side === IntentOrderSide.Sell &&
    currentQuantityAtoms === 0n &&
    snapshot.openOrders.every((order) => order.symbol !== intent.symbol) &&
    instrumentMarket(intent.symbol) === MarketKind.Equity
  const collateral = (proposedOrderNotional * 3n + 1n) / 2n
  if (openingShort && collateral > BigInt(snapshot.account.buyingPowerMicros))
    return Result.fail({
      _tag: 'BuyingPowerExceeded',
      availableMicros: snapshot.account.buyingPowerMicros,
      proposedMicros: collateral.toString(),
    })
  if (intent.side === IntentOrderSide.Sell && quantityEnvelope.success.afterIntentMinimumMicros < 0n && !openingShort) {
    return Result.fail({
      _tag: 'IncreasingSellUnsupported',
      symbol: intent.symbol,
      currentQuantityAtoms: quantityEnvelope.success.beforeIntentMinimumMicros.toString(),
      projectedQuantityAtoms: quantityEnvelope.success.afterIntentMinimumMicros.toString(),
    })
  }

  if (projectedSymbol > BigInt(limits.maxPositionNotionalMicros) && projectedSymbol >= currentSymbol) {
    return Result.fail({
      _tag: 'PositionNotionalLimitExceeded',
      symbol: intent.symbol,
      limitMicros: limits.maxPositionNotionalMicros,
      projectedMicros: projectedSymbol.toString(),
    })
  }

  if (projectedGross > BigInt(limits.maxGrossNotionalMicros) && projectedGross >= currentGross) {
    return Result.fail({
      _tag: 'GrossNotionalLimitExceeded',
      limitMicros: limits.maxGrossNotionalMicros,
      projectedMicros: projectedGross.toString(),
    })
  }

  if (
    !exposureReducingClose &&
    projectedNetExposure > BigInt(context.maxNetExposureMicros) &&
    projectedNetExposure >= currentNetExposure
  ) {
    return Result.fail({
      _tag: 'NetExposureLimitExceeded',
      limitMicros: context.maxNetExposureMicros,
      projectedMicros: projectedNetExposure.toString(),
    })
  }

  const projectedDailyTradedNotional = BigInt(context.currentDailyTradedNotionalMicros) + proposedOrderNotional
  if (
    !exposureReducingClose &&
    context.maxDailyTradedNotionalMicros !== null &&
    projectedDailyTradedNotional > BigInt(context.maxDailyTradedNotionalMicros)
  ) {
    return Result.fail({
      _tag: 'DailyTradedNotionalLimitExceeded',
      limitMicros: context.maxDailyTradedNotionalMicros,
      projectedMicros: projectedDailyTradedNotional.toString(),
    })
  }

  const dailyLoss = BigInt(snapshot.account.lastEquityMicros) - BigInt(snapshot.account.equityMicros)
  const observedLoss = dailyLoss > 0n ? dailyLoss : 0n
  const enforcedDailyLossLimit = exposureReducingClose
    ? context.hardCloseLimits?.maxDailyLossMicros
    : limits.maxDailyLossMicros
  if (enforcedDailyLossLimit !== undefined && observedLoss > BigInt(enforcedDailyLossLimit)) {
    return Result.fail({
      _tag: 'DailyLossLimitExceeded',
      limitMicros: enforcedDailyLossLimit,
      observedMicros: observedLoss.toString(),
    })
  }
  const drawdown = BigInt(context.peakEquityMicros) - BigInt(snapshot.account.equityMicros)
  const observedDrawdown = drawdown > 0n ? drawdown : 0n
  if (!exposureReducingClose && observedDrawdown > BigInt(context.maxDrawdownMicros)) {
    return Result.fail({
      _tag: 'DrawdownLimitExceeded',
      limitMicros: context.maxDrawdownMicros,
      observedMicros: observedDrawdown.toString(),
    })
  }
  // Recheck the final order and current broker marks without changing sealed Jev decisions.
  if (!context.closeOnly && authority.strategy.name === 'jev' && isBracketProtection(intent.protection)) {
    const protocol = { schemaVersion: authority.strategy.parameterSchemaVersion }
    if (isJevProtocolV52OrNewer(protocol)) {
      if (context.dayStartEquityMicros === null)
        return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: intent.symbol })
      const sessionLoss = BigInt(context.dayStartEquityMicros) - BigInt(snapshot.account.equityMicros)
      const incurredLoss = sessionLoss > observedLoss ? sessionLoss : observedLoss
      const { maxAggregateOpenRiskBps } = portfolioRiskPolicyForProtocol(protocol)
      return validateBracketRisk(snapshot, intent, intent.protection, {
        open: (BigInt(snapshot.account.equityMicros) * BigInt(maxAggregateOpenRiskBps)) / 10_000n,
        daily: BigInt(limits.maxDailyLossMicros) - incurredLoss,
        drawdown: BigInt(context.maxDrawdownMicros) - observedDrawdown,
      })
    }
  }
  return Result.succeed(undefined)
}
