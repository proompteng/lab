import { Result } from 'effect'

import { alpacaOrderSideToContract } from '../../broker/alpaca/wire-adapters'
import type { Position } from '../../broker/alpaca/model'
import { BrokerEnvironment } from '../../broker/identity'
import { MarketKind, instrumentMarket } from '../../instruments'
import { isJevProtocolV52OrNewer, isJevProtocolV60OrNewer, isJevProtocolV62OrNewer } from '../../jev/protocol-features'
import { portfolioRiskPolicyForProtocol } from '../../jev/v47-equity-policy'
import { evaluateV62OpeningEquityDailyLossState, v62PortfolioRiskPolicyForRiskScale } from '../../jev/v62-risk-policy'
import { cappedMicros, xenonPaperEntryLimits } from '../../jev/xenon-capital'
import { quantityScale } from '../../quantity'
import { divideUp } from '../../risk/account-protection'
import { evaluateFundedF1Pair } from '../../strategy/xenon-intraday-core/opening-pair-economics'
import { defaultXenonIntradayCorePolicy } from '../../strategy/xenon-intraday-core/policy'
import { usdToNotionalMicros } from '../../strategy/xenon-intraday-core/signals'
import type { ExecutionCapitalLimits, MutationExecutionAuthority } from '../authority'
import { OrderSide as IntentOrderSide, isBracketProtection, submittedBrokerOrderCount, type Intent } from '../contracts'
import {
  evaluateSessionDrawdownState,
  jevBracketRiskBudgets,
  validateBracketRisk,
  type SessionDrawdownEvaluation,
} from './bracket-risk'
import { validateIntentAuthorityBinding, validateSnapshotBindings } from './binding'
import type { ExecutionCapitalLimitContext, ExecutionCapitalLimitFailure, ExecutionCapitalSnapshot } from './types'
import {
  absolute,
  emptyPendingSymbolExposure,
  maximumAbsoluteExposureAcrossPendingFills,
  ocoOrderGroupKey,
  signedIntentNotional,
  symbolQuantityEnvelopeAfterPendingOrders,
  validatePendingSellCoverage,
} from './order-pricing'
import { pendingExposureBySymbol, sumGroupedWorstCase, type PendingOrderAmount } from '../pending-exposure'

const isCoveredExitOrders = (orders: readonly PendingOrderAmount[], coveringAtoms: bigint): boolean => {
  if (orders.length === 0 || coveringAtoms <= 0n) return false
  const quantities: { readonly group: string | undefined; readonly amount: bigint }[] = []
  for (const { group, remainingAtoms } of orders) {
    if (remainingAtoms === undefined || remainingAtoms <= 0n) return false
    quantities.push({ group, amount: remainingAtoms })
  }
  return sumGroupedWorstCase(quantities) <= coveringAtoms
}

const existingOpeningOrderFundingMicros = (
  positions: readonly Position[],
  orders: readonly PendingOrderAmount[],
): bigint => {
  const bySymbol = new Map<string, { buys: PendingOrderAmount[]; sells: PendingOrderAmount[] }>()
  for (const order of orders) {
    const bucket = bySymbol.get(order.symbol) ?? { buys: [], sells: [] }
    if (order.side === 'BUY') bucket.buys.push(order)
    else bucket.sells.push(order)
    bySymbol.set(order.symbol, bucket)
  }
  let funding = 0n
  for (const [symbol, bucket] of bySymbol) {
    const held = positions.filter((position) => position.symbol === symbol)
    const heldPosition = held.length === 1 ? held[0] : undefined
    const heldAtoms = heldPosition === undefined ? 0n : BigInt(heldPosition.quantityAtoms)
    if (bucket.buys.length > 0 && !isCoveredExitOrders(bucket.buys, -heldAtoms)) {
      funding += sumGroupedWorstCase(bucket.buys)
    }
    if (bucket.sells.length > 0 && !isCoveredExitOrders(bucket.sells, heldAtoms)) {
      const openingShortNotional = sumGroupedWorstCase(bucket.sells)
      funding += (openingShortNotional * 3n + 1n) / 2n
    }
  }
  return funding
}

export interface ExecutionCapitalPricing {
  readonly proposedExposureNotional: bigint
  readonly proposedOrderNotional: bigint
  readonly openOrderNotionals: ReadonlyMap<string, bigint>
  readonly buyingPowerMicros: string
}

export const validateExecutionCapitalLimits = <E>(
  authority: MutationExecutionAuthority,
  limits: ExecutionCapitalLimits,
  intent: Intent,
  snapshot: ExecutionCapitalSnapshot,
  price: (snapshot: ExecutionCapitalSnapshot) => Result.Result<ExecutionCapitalPricing, E>,
  context: ExecutionCapitalLimitContext,
): Result.Result<void, ExecutionCapitalLimitFailure | E> => {
  const binding = validateIntentAuthorityBinding(authority, intent)
  if (Result.isFailure(binding)) return Result.fail(binding.failure)
  const snapshotBinding = validateSnapshotBindings(authority, snapshot)
  if (Result.isFailure(snapshotBinding)) return Result.fail(snapshotBinding.failure)

  const protocol = { schemaVersion: authority.strategy.parameterSchemaVersion }
  const isJevV62 = authority.strategy.name === 'jev' && isJevProtocolV62OrNewer(protocol)
  const isJevV60 = authority.strategy.name === 'jev' && (isJevProtocolV60OrNewer(protocol) || isJevV62)
  const isV8RiskPolicy = context.riskPolicySchemaVersion === 'bayn.execution-risk-policy.v8'
  const isV8PaperEntry =
    !context.closeOnly &&
    isJevV60 &&
    isV8RiskPolicy &&
    authority.brokerIdentity.environment === BrokerEnvironment.Sandbox
  const tripleRiskActive = isV8PaperEntry && context.committedXenonTripleRisk === true
  let sessionState: SessionDrawdownEvaluation | undefined
  // A verified entry balance can recover before the next valuation. Record
  // a halt before pricing or any other order check can mask the breach.
  if (isV8PaperEntry && isJevV62) {
    if (context.dayStartEquityMicros === null) {
      return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: intent.symbol })
    }
    const v62PaperLimits = xenonPaperEntryLimits(BigInt(snapshot.account.equityMicros), tripleRiskActive, protocol)
    const v62DailyLossLimitMicros = cappedMicros(BigInt(limits.maxDailyLossMicros), v62PaperLimits.maxDailyLossMicros)
    const openingDailyLoss = evaluateV62OpeningEquityDailyLossState({
      openingEquityMicros: context.dayStartEquityMicros,
      currentEquityMicros: snapshot.account.equityMicros,
      maxDailyLossMicros: v62DailyLossLimitMicros,
      priorDenial: context.sessionDrawdown?.priorDenial ?? false,
      symbol: intent.symbol,
    })
    if (Result.isFailure(openingDailyLoss)) return Result.fail(openingDailyLoss.failure)
    if (openingDailyLoss.success.halted) {
      if (context.sessionDrawdown?.priorDenial === true) {
        const policy = v62PortfolioRiskPolicyForRiskScale(tripleRiskActive)
        return Result.fail({
          _tag: 'SessionDrawdownHalted',
          limitBps: policy.hardHaltDrawdownBps,
          observedBpsFloor: openingDailyLoss.success.observedLossBpsFloor,
        })
      }
      return Result.fail({
        _tag: 'DailyLossLimitExceeded',
        limitMicros: v62DailyLossLimitMicros.toString(),
        observedMicros: openingDailyLoss.success.incurredDailyLossMicros.toString(),
      })
    }
  } else if (isV8PaperEntry) {
    const recorded = context.sessionDrawdown
    if (recorded === undefined) return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: intent.symbol })
    const policy = portfolioRiskPolicyForProtocol(protocol, tripleRiskActive)
    const evaluatedSession = evaluateSessionDrawdownState({
      equityMicros: snapshot.account.equityMicros,
      recorded,
      hardHaltDrawdownBps: policy.hardHaltDrawdownBps,
      symbol: intent.symbol,
    })
    if (Result.isFailure(evaluatedSession)) return Result.fail(evaluatedSession.failure)
    sessionState = evaluatedSession.success
    if (sessionState.halted)
      return Result.fail({
        _tag: 'SessionDrawdownHalted',
        limitBps: sessionState.limitBps,
        observedBpsFloor: sessionState.observedBpsFloor,
      })
  }

  const openingShortBracket = isV8PaperEntry && intent.protection?._tag === 'EquityShortBracket'
  const bid = openingShortBracket ? context.committedShortBidMicros : undefined
  if (openingShortBracket && bid === undefined)
    return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: intent.symbol })

  const pricing = price(snapshot)
  if (Result.isFailure(pricing)) return Result.fail(pricing.failure)
  const {
    proposedExposureNotional: intentExposureNotional,
    proposedOrderNotional: brokerOrderNotional,
    openOrderNotionals,
    buyingPowerMicros,
  } = pricing.success
  if (!context.closeOnly) {
    const pendingSellCoverage = validatePendingSellCoverage(snapshot)
    if (Result.isFailure(pendingSellCoverage)) return Result.fail(pendingSellCoverage.failure)
  }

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
  const pendingOrders: PendingOrderAmount[] = []
  for (const order of snapshot.openOrders) {
    const notional = openOrderNotionals.get(order.brokerOrderId)
    if (notional === undefined) {
      return Result.fail({
        _tag: 'OpenOrderNotionalUnavailable',
        brokerOrderId: order.brokerOrderId,
        symbol: order.symbol,
      })
    }
    pendingOrders.push({
      symbol: order.symbol,
      side: alpacaOrderSideToContract(order.side) === IntentOrderSide.Buy ? 'BUY' : 'SELL',
      amount: absolute(notional),
      group: ocoOrderGroupKey(order),
      remainingAtoms:
        order.quantityAtoms === undefined ? undefined : BigInt(order.quantityAtoms) - BigInt(order.filledQuantityAtoms),
    })
  }
  const pendingBySymbol = pendingExposureBySymbol(snapshot.positions, pendingOrders)

  const quantityEnvelope = symbolQuantityEnvelopeAfterPendingOrders(intent, snapshot)
  if (Result.isFailure(quantityEnvelope)) return Result.fail(quantityEnvelope.failure)
  const envelope = quantityEnvelope.success
  const { currentQuantityAtoms, signedIntentQuantityAtoms } = envelope
  // A short can fill at the higher bid. Its lower sell limit still bounds proceeds
  // for stop loss, but cannot buy room under the grant or collateral ceilings.
  const bidNotional = bid === undefined ? 0n : divideUp(bid * BigInt(intent.quantityAtoms), quantityScale)
  const proposedExposureNotional = bidNotional > intentExposureNotional ? bidNotional : intentExposureNotional
  const proposedOrderNotional = bidNotional > brokerOrderNotional ? bidNotional : brokerOrderNotional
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
    const lower = absolute(after ? envelope.afterIntentMinimumAtoms : envelope.beforeIntentMinimumAtoms)
    const upper = absolute(after ? envelope.afterIntentMaximumAtoms : envelope.beforeIntentMaximumAtoms)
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
  const projectedQuantityAtoms = currentQuantityAtoms + signedIntentQuantityAtoms
  const exposureReducingClose =
    context.closeOnly &&
    !isBracketProtection(intent.protection) &&
    currentQuantityAtoms * symbolValue > 0n &&
    (intent.side === IntentOrderSide.Sell
      ? envelope.beforeIntentMinimumAtoms > 0n &&
        envelope.afterIntentMinimumAtoms >= 0n &&
        envelope.afterIntentMaximumAtoms < envelope.beforeIntentMaximumAtoms
      : envelope.beforeIntentMaximumAtoms < 0n &&
        envelope.afterIntentMaximumAtoms <= 0n &&
        envelope.afterIntentMinimumAtoms > envelope.beforeIntentMinimumAtoms) &&
    projectedGross < currentGross

  if (context.closeOnly && !exposureReducingClose) {
    return Result.fail({
      _tag: 'CloseOnlyOrderNotReducing',
      symbol: intent.symbol,
      side: intent.side,
      currentQuantityAtoms: currentQuantityAtoms.toString(),
      projectedQuantityAtoms: projectedQuantityAtoms.toString(),
    })
  }

  const enforceV60Fence = !context.closeOnly && !exposureReducingClose && (isJevV60 || isV8RiskPolicy)
  const paperLimits = enforceV60Fence
    ? xenonPaperEntryLimits(BigInt(snapshot.account.equityMicros), tripleRiskActive, protocol)
    : undefined
  const effectiveLimit = (mandate: string, paperCap: bigint | undefined) =>
    paperCap === undefined ? BigInt(mandate) : cappedMicros(BigInt(mandate), paperCap)
  const effectiveMaxOrderMicros = effectiveLimit(limits.maxOrderNotionalMicros, paperLimits?.maxOrderNotionalMicros)
  const effectiveMaxPositionMicros = effectiveLimit(
    limits.maxPositionNotionalMicros,
    paperLimits?.maxSymbolExposureMicros,
  )
  const effectiveMaxGrossMicros = effectiveLimit(limits.maxGrossNotionalMicros, paperLimits?.maxGrossExposureMicros)
  const effectiveMaxNetMicros = effectiveLimit(context.maxNetExposureMicros, paperLimits?.maxNetExposureMicros)
  const effectiveMaxDailyLossMicros = effectiveLimit(limits.maxDailyLossMicros, paperLimits?.maxDailyLossMicros)
  const effectiveMaxDrawdownMicros = effectiveLimit(context.maxDrawdownMicros, paperLimits?.maxDrawdownMicros)

  const enforcedOrderLimit = exposureReducingClose
    ? context.hardCloseLimits?.maxOrderNotionalMicros
    : effectiveMaxOrderMicros.toString()
  if (enforcedOrderLimit !== undefined && proposedOrderNotional > BigInt(enforcedOrderLimit)) {
    return Result.fail({
      _tag: 'OrderNotionalLimitExceeded',
      limitMicros: enforcedOrderLimit,
      proposedMicros: proposedOrderNotional.toString(),
    })
  }
  const existingOpeningFunding = enforceV60Fence
    ? existingOpeningOrderFundingMicros(snapshot.positions, pendingOrders)
    : 0n
  const v60PaperEntry =
    isJevV60 && authority.brokerIdentity.environment === BrokerEnvironment.Sandbox && paperLimits !== undefined
  if (v60PaperEntry && !isBracketProtection(intent.protection))
    return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: intent.symbol })
  // V60 prices both opening sides with their actual bracket and fees in validateBracketRisk.
  const requiredBuyFunding = existingOpeningFunding + proposedOrderNotional
  if (
    !exposureReducingClose &&
    !v60PaperEntry &&
    intent.side === IntentOrderSide.Buy &&
    requiredBuyFunding > BigInt(buyingPowerMicros)
  ) {
    return Result.fail({
      _tag: 'BuyingPowerExceeded',
      availableMicros: buyingPowerMicros,
      proposedMicros: requiredBuyFunding.toString(),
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
  const requiredShortFunding = existingOpeningFunding + collateral
  if (openingShort && !v60PaperEntry && requiredShortFunding > BigInt(buyingPowerMicros))
    return Result.fail({
      _tag: 'BuyingPowerExceeded',
      availableMicros: buyingPowerMicros,
      proposedMicros: requiredShortFunding.toString(),
    })
  if (intent.side === IntentOrderSide.Sell && envelope.afterIntentMinimumAtoms < 0n && !openingShort) {
    return Result.fail({
      _tag: 'IncreasingSellUnsupported',
      symbol: intent.symbol,
      currentQuantityAtoms: envelope.beforeIntentMinimumAtoms.toString(),
      projectedQuantityAtoms: envelope.afterIntentMinimumAtoms.toString(),
    })
  }

  if (projectedSymbol > effectiveMaxPositionMicros && projectedSymbol >= currentSymbol) {
    return Result.fail({
      _tag: 'PositionNotionalLimitExceeded',
      symbol: intent.symbol,
      limitMicros: effectiveMaxPositionMicros.toString(),
      projectedMicros: projectedSymbol.toString(),
    })
  }

  if (projectedGross > effectiveMaxGrossMicros && projectedGross >= currentGross) {
    return Result.fail({
      _tag: 'GrossNotionalLimitExceeded',
      limitMicros: effectiveMaxGrossMicros.toString(),
      projectedMicros: projectedGross.toString(),
    })
  }

  if (
    !exposureReducingClose &&
    projectedNetExposure > effectiveMaxNetMicros &&
    projectedNetExposure >= currentNetExposure
  ) {
    return Result.fail({
      _tag: 'NetExposureLimitExceeded',
      limitMicros: effectiveMaxNetMicros.toString(),
      projectedMicros: projectedNetExposure.toString(),
    })
  }

  if (
    isV8PaperEntry &&
    context.committedF1HedgeHeldDirSymbols !== undefined &&
    context.committedF1HedgeHeldDirSymbols.length > 0
  ) {
    const hedgeSide = intent.side === IntentOrderSide.Buy ? 'LONG' : 'SHORT'
    const dirSide = hedgeSide === 'LONG' ? 'SHORT' : 'LONG'
    const heldDirSet = new Set(context.committedF1HedgeHeldDirSymbols)
    let heldDirExposureMicros = 0n
    let wrongSide = false
    for (const position of snapshot.positions) {
      if (position.symbol === intent.symbol || !heldDirSet.has(position.symbol)) continue
      const qty = BigInt(position.quantityAtoms)
      if (qty === 0n) continue
      if (hedgeSide === 'LONG' ? qty > 0n : qty < 0n) {
        wrongSide = true
        break
      }
      heldDirExposureMicros += absolute(BigInt(position.marketValueMicros))
    }
    const minOrderNotionalMicros = usdToNotionalMicros(defaultXenonIntradayCorePolicy.minOrderNotionalUsd)
    const f1Check = wrongSide
      ? { admitted: false as const, reason: 'WRONG_RELATIVE_DIRECTION' as const }
      : evaluateFundedF1Pair({
          hedgeSide,
          dirSide,
          hedgeNotionalMicros: brokerOrderNotional,
          dirNotionalMicros: heldDirExposureMicros,
          hedgeExposureNotionalMicros: proposedExposureNotional,
          dirExposureNotionalMicros: heldDirExposureMicros,
          unfilledHedgeNotionalMicros:
            intentExposureNotional < brokerOrderNotional ? intentExposureNotional : brokerOrderNotional,
          minOrderNotionalMicros,
        })
    if (!f1Check.admitted && f1Check.reason !== null) {
      return Result.fail({
        _tag: 'F1HedgeExposureReversal',
        symbol: intent.symbol,
        reason: f1Check.reason,
        hedgeNotionalMicros: brokerOrderNotional.toString(),
        hedgeExposureNotionalMicros: proposedExposureNotional.toString(),
        heldDirExposureMicros: heldDirExposureMicros.toString(),
      })
    }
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

  const dailyBaselineMicros =
    isJevV62 && context.dayStartEquityMicros !== null
      ? BigInt(context.dayStartEquityMicros)
      : BigInt(snapshot.account.lastEquityMicros)
  const dailyLoss = dailyBaselineMicros - BigInt(snapshot.account.equityMicros)
  const observedLoss = dailyLoss > 0n ? dailyLoss : 0n
  const enforcedDailyLossLimit = exposureReducingClose
    ? context.hardCloseLimits?.maxDailyLossMicros
    : effectiveMaxDailyLossMicros.toString()
  if (enforcedDailyLossLimit !== undefined && observedLoss > BigInt(enforcedDailyLossLimit)) {
    return Result.fail({
      _tag: 'DailyLossLimitExceeded',
      limitMicros: enforcedDailyLossLimit,
      observedMicros: observedLoss.toString(),
    })
  }
  const drawdown = BigInt(context.peakEquityMicros) - BigInt(snapshot.account.equityMicros)
  const observedDrawdown = drawdown > 0n ? drawdown : 0n
  if (!exposureReducingClose && observedDrawdown > effectiveMaxDrawdownMicros) {
    return Result.fail({
      _tag: 'DrawdownLimitExceeded',
      limitMicros: effectiveMaxDrawdownMicros.toString(),
      observedMicros: observedDrawdown.toString(),
    })
  }
  // Recheck the final order and current broker marks without changing sealed Jev decisions.
  if (!context.closeOnly && authority.strategy.name === 'jev' && isBracketProtection(intent.protection)) {
    if (isJevProtocolV52OrNewer(protocol) || isJevV62) {
      if (context.dayStartEquityMicros === null)
        return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: intent.symbol })
      const equityMicros = BigInt(snapshot.account.equityMicros)
      const lastEquityMicros = BigInt(snapshot.account.lastEquityMicros)
      const dayStartEquityMicros = BigInt(context.dayStartEquityMicros)
      const dailyAnchorEquityMicros = isJevV62
        ? dayStartEquityMicros
        : dayStartEquityMicros > lastEquityMicros
          ? dayStartEquityMicros
          : lastEquityMicros
      const { maxAggregateOpenRiskBps } = isJevV62
        ? v62PortfolioRiskPolicyForRiskScale(tripleRiskActive)
        : portfolioRiskPolicyForProtocol(protocol, tripleRiskActive)
      const v62HedgeEligibleSymbols = isJevV62
        ? new Set([...(context.committedF1HedgeHeldDirSymbols ?? []), ...(context.committedHedgeEligibleSymbols ?? [])])
        : undefined
      const v62CandidateHedgeEligible =
        isJevV62 &&
        (context.committedCandidateHedgeEligible === true ||
          (context.committedF1HedgeHeldDirSymbols !== undefined && context.committedF1HedgeHeldDirSymbols.length > 0))
      return validateBracketRisk(
        { ...snapshot, account: { ...snapshot.account, buyingPowerMicros } },
        intent,
        intent.protection,
        jevBracketRiskBudgets({
          equityMicros,
          maxAggregateOpenRiskBps,
          maxDailyLossMicros: effectiveMaxDailyLossMicros,
          dailyAnchorEquityMicros,
          maxDrawdownMicros: effectiveMaxDrawdownMicros,
          peakEquityMicros: BigInt(context.peakEquityMicros),
          ...(sessionState === undefined ? {} : { sessionHeadroomMicros: sessionState.remainingHeadroomMicros }),
        }),
        v60PaperEntry
          ? {
              maxOrderRiskMicros: paperLimits.maxOrderRiskMicros,
              openingFundingMicros: existingOpeningFunding,
              referencePriceMicros: bid,
              protocol,
              ...(v62HedgeEligibleSymbols !== undefined && v62HedgeEligibleSymbols.size > 0
                ? { hedgeEligibleSymbols: v62HedgeEligibleSymbols }
                : {}),
              ...(v62CandidateHedgeEligible ? { candidateHedgeEligible: true } : {}),
              ...(sessionState === undefined ? {} : { sessionDrawdown: sessionState }),
            }
          : undefined,
      )
    }
  }
  return Result.succeed(undefined)
}
