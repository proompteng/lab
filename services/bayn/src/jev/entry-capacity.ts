import { Result } from 'effect'

import { resolveXenonRiskScaleSelection } from './protocol-schema'
import { cappedMicros, xenonPaperEntryLimits } from './xenon-capital'
import { OrderSide, OrderType } from '../execution/contracts'
import {
  bindingAggregateRiskBudget,
  evaluateSessionDrawdownState,
  jevBracketRiskBudgets,
} from '../execution/mutation-authority/bracket-risk'
import { normalizedProtectionActivity } from '../execution/reconciled-protection-orders'
import type { BaynFeatureFlags } from '../feature-flags/catalog'
import { heldStopRiskBreakdown } from './held-stop-risk'
import { isTerminalJevOrder, JevPurpose, type JevPortfolio } from './portfolio'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import type { JevProtocolMaterial } from './protocol'
import { isJevProtocolV52OrNewer, isJevProtocolV60OrNewer, isJevProtocolV62OrNewer } from './protocol-features'
import { portfolioRiskPolicyForProtocol } from './v47-equity-policy'
import { evaluateV62OpeningEquityDailyLossState, v62PortfolioRiskPolicyForRiskScale } from './v62-risk-policy'

export const entryCapacity = (
  observation: {
    readonly protocol: JevProtocolMaterial
    readonly portfolio?: JevPortfolio
  },
  options?: { readonly featureFlags?: BaynFeatureFlags },
) => {
  const isV62 = isJevProtocolV62OrNewer(observation.protocol)
  const v52Concurrent = isJevProtocolV52OrNewer(observation.protocol) || isV62
  const isV60 = isJevProtocolV60OrNewer(observation.protocol) || isV62
  const tripleRisk = isV62
    ? options?.featureFlags?.xenonTripleRisk === true
    : resolveXenonRiskScaleSelection(observation.protocol, options?.featureFlags?.xenonTripleRisk).flagEnabled
  const portfolioRiskPolicy = isV62
    ? v62PortfolioRiskPolicyForRiskScale(tripleRisk)
    : portfolioRiskPolicyForProtocol(observation.protocol, tripleRisk)
  const portfolio =
    v52Concurrent && observation.portfolio?.purpose === JevPurpose.Entry ? observation.portfolio : undefined
  const state = portfolio?.brokerState
  const heldPositions = state?.positions.filter((position) => BigInt(position.quantityAtoms) !== 0n) ?? []
  const heldSymbols = new Set(heldPositions.map((position) => position.symbol))
  const openPositions = heldSymbols.size
  if (v52Concurrent && openPositions >= observation.protocol.maximumPositions) {
    return null
  }
  const equityMicros = BigInt(state?.account.equityMicros ?? 0)
  const buyingPowerMicros = BigInt(state?.account.buyingPowerMicros ?? 0)
  const paperLimits = xenonPaperEntryLimits(equityMicros, tripleRisk, observation.protocol)
  const perOrderRiskBudgetMicros = paperLimits.maxOrderRiskMicros
  let heldGrossMicros = 0n
  let heldNetMicros = 0n
  let heldOpenRiskMicros = 0n
  let heldLongOpenRiskMicros = 0n
  let heldShortOpenRiskMicros = 0n
  const heldClusterDirectionCounts = new Map<string, number>()
  if (state !== undefined && equityMicros > 0n) {
    const openOrders = state.orders
    if (isV60) {
      const activity = portfolio?.protectionActivity
      const risk = heldStopRiskBreakdown(
        heldPositions,
        openOrders
          .filter((order) => !isTerminalJevOrder(order.status))
          .map((order) => ({
            ...order,
            group: order.parentBrokerOrderId ?? order.brokerOrderId,
            activity: activity?.[order.brokerOrderId] ?? normalizedProtectionActivity(order.status),
          })),
        { protocol: observation.protocol, feeAt: state.account.observedAt },
      )
      if (Result.isFailure(risk)) return null
      heldOpenRiskMicros = risk.success.effectiveRiskMicros
      heldLongOpenRiskMicros = risk.success.longRiskMicros
      heldShortOpenRiskMicros = risk.success.shortRiskMicros
    }
    for (const position of heldPositions) {
      const mv = BigInt(position.marketValueMicros)
      const absMv = mv < 0n ? -mv : mv
      const qtyAtoms = BigInt(position.quantityAtoms)
      const direction = qtyAtoms < 0n ? 'SHORT' : 'LONG'
      heldGrossMicros += absMv
      heldNetMicros += direction === 'SHORT' ? -absMv : absMv
      const cluster = portfolioRiskClusterForSymbol(position.symbol)
      if (cluster !== undefined) {
        const key = `${cluster}:${direction}`
        heldClusterDirectionCounts.set(key, (heldClusterDirectionCounts.get(key) ?? 0) + 1)
      }
      if (isV60) continue

      const absQty = qtyAtoms < 0n ? -qtyAtoms : qtyAtoms
      const expectedExitSide = direction === 'SHORT' ? OrderSide.Buy : OrderSide.Sell
      let coveredAtoms = 0n
      let remainingCoveredRiskMicros = 0n
      const activeStopOrders = openOrders.filter(
        (order) =>
          order.symbol === position.symbol &&
          order.side === expectedExitSide &&
          order.orderType === OrderType.StopLimit &&
          !isTerminalJevOrder(order.status),
      )
      const avgEntryMicros = BigInt(position.averageEntryPriceMicros)
      const matchingStops = activeStopOrders
        .map((order) => {
          const stopMarkStr = order.stopPriceMicros ?? order.limitPriceMicros
          const remainingAtoms =
            order.quantityAtoms === undefined
              ? absQty
              : BigInt(order.quantityAtoms) > BigInt(order.filledQuantityAtoms)
                ? BigInt(order.quantityAtoms) - BigInt(order.filledQuantityAtoms)
                : 0n
          if (stopMarkStr === undefined || stopMarkStr === null || remainingAtoms <= 0n || avgEntryMicros <= 0n)
            return null
          const stopMarkMicros = BigInt(stopMarkStr)
          const perShareRisk =
            direction === 'SHORT'
              ? stopMarkMicros > avgEntryMicros
                ? stopMarkMicros - avgEntryMicros
                : 0n
              : avgEntryMicros > stopMarkMicros
                ? avgEntryMicros - stopMarkMicros
                : 0n
          return { remainingAtoms, perShareRisk }
        })
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
        .sort((left, right) =>
          right.perShareRisk > left.perShareRisk ? 1 : right.perShareRisk < left.perShareRisk ? -1 : 0,
        )
      const unrealizedPnlMicros = BigInt(position.unrealizedPnlMicros)
      const underwaterLossMicros = unrealizedPnlMicros < 0n ? -unrealizedPnlMicros : 0n
      for (const stop of matchingStops) {
        if (coveredAtoms >= absQty) break
        const allocAtoms = absQty - coveredAtoms < stop.remainingAtoms ? absQty - coveredAtoms : stop.remainingAtoms
        coveredAtoms += allocAtoms
        const allocEntryRiskMicros = (allocAtoms * stop.perShareRisk + 999_999_999n) / 1_000_000_000n
        // Clamp underwater offset per stop allocation so a triggered/above-mark stop cannot offset risk on a lower stop.
        const allocUnderwaterLossMicros = underwaterLossMicros > 0n ? (underwaterLossMicros * allocAtoms) / absQty : 0n
        if (allocEntryRiskMicros > allocUnderwaterLossMicros) {
          remainingCoveredRiskMicros += allocEntryRiskMicros - allocUnderwaterLossMicros
        }
      }
      const uncoveredAtoms = absQty - coveredAtoms
      const fallbackPositionRiskMicros = (equityMicros * BigInt(portfolioRiskPolicy.riskBudgetBps)) / 10_000n
      const uncoveredRiskMicros =
        uncoveredAtoms > 0n ? (fallbackPositionRiskMicros * uncoveredAtoms + absQty - 1n) / absQty : 0n
      heldOpenRiskMicros += remainingCoveredRiskMicros + uncoveredRiskMicros
    }
  }
  const weightLimit = (bps: number) => (equityMicros > 0n ? (equityMicros * BigInt(bps)) / 10_000n : 0n)
  let maxAggregateOpenRiskMicros = weightLimit(portfolioRiskPolicy.maxAggregateOpenRiskBps)
  if (isV60 && equityMicros > 0n && portfolio?.entryRiskBudget !== undefined) {
    const entryRiskBudget = portfolio.entryRiskBudget
    const dayStartEquityMicros = BigInt(entryRiskBudget.dayStartEquityMicros)
    const maxDailyLossMicros = cappedMicros(BigInt(entryRiskBudget.maxDailyLossMicros), paperLimits.maxDailyLossMicros)
    const maxDrawdownMicros = cappedMicros(BigInt(entryRiskBudget.maxDrawdownMicros), paperLimits.maxDrawdownMicros)
    if (isV62) {
      const dailyLossState = evaluateV62OpeningEquityDailyLossState({
        openingEquityMicros: dayStartEquityMicros,
        currentEquityMicros: equityMicros,
        maxDailyLossMicros,
        priorDenial: entryRiskBudget.sessionDrawdown.priorDenial,
        symbol: 'ACCOUNT',
      })
      if (Result.isFailure(dailyLossState) || dailyLossState.success.halted) {
        return null
      }
      const budgets = jevBracketRiskBudgets({
        equityMicros,
        maxAggregateOpenRiskBps: portfolioRiskPolicy.maxAggregateOpenRiskBps,
        maxDailyLossMicros,
        dailyAnchorEquityMicros: dayStartEquityMicros,
        maxDrawdownMicros,
        peakEquityMicros: BigInt(entryRiskBudget.peakEquityMicros),
      })
      maxAggregateOpenRiskMicros = bindingAggregateRiskBudget(budgets).limitMicros
    } else {
      const evaluatedSession = evaluateSessionDrawdownState({
        equityMicros: equityMicros.toString(),
        recorded: entryRiskBudget.sessionDrawdown,
        hardHaltDrawdownBps: portfolioRiskPolicy.hardHaltDrawdownBps,
        symbol: 'ACCOUNT',
      })
      if (Result.isFailure(evaluatedSession) || evaluatedSession.success.halted) {
        return null
      }
      const lastEquityMicros =
        entryRiskBudget.lastEquityMicros === undefined ? dayStartEquityMicros : BigInt(entryRiskBudget.lastEquityMicros)
      const dailyAnchorEquityMicros = dayStartEquityMicros > lastEquityMicros ? dayStartEquityMicros : lastEquityMicros
      const budgets = jevBracketRiskBudgets({
        equityMicros,
        maxAggregateOpenRiskBps: portfolioRiskPolicy.maxAggregateOpenRiskBps,
        maxDailyLossMicros,
        dailyAnchorEquityMicros,
        maxDrawdownMicros,
        peakEquityMicros: BigInt(entryRiskBudget.peakEquityMicros),
        sessionHeadroomMicros: evaluatedSession.success.remainingHeadroomMicros,
      })
      maxAggregateOpenRiskMicros = bindingAggregateRiskBudget(budgets).limitMicros
    }
  }
  const remainingOpenRiskMicros =
    maxAggregateOpenRiskMicros > heldOpenRiskMicros ? maxAggregateOpenRiskMicros - heldOpenRiskMicros : 0n
  const hardHaltRiskMicros =
    !isV62 && isV60 && tripleRisk ? weightLimit(portfolioRiskPolicy.hardHaltDrawdownBps) : maxAggregateOpenRiskMicros
  const sessionRiskBudgetMicros =
    hardHaltRiskMicros < maxAggregateOpenRiskMicros ? hardHaltRiskMicros : maxAggregateOpenRiskMicros
  const remainingSessionRiskMicros =
    sessionRiskBudgetMicros > heldOpenRiskMicros ? sessionRiskBudgetMicros - heldOpenRiskMicros : 0n
  if (
    v52Concurrent &&
    equityMicros > 0n &&
    (isV62
      ? maxAggregateOpenRiskMicros <= 0n ||
        (heldLongOpenRiskMicros >= maxAggregateOpenRiskMicros && heldShortOpenRiskMicros >= maxAggregateOpenRiskMicros)
      : remainingOpenRiskMicros <= 0n)
  ) {
    return null
  }
  const maxSymbolExposureMicros = isV60
    ? cappedMicros(paperLimits.maxOrderNotionalMicros, paperLimits.maxSymbolExposureMicros)
    : undefined
  const maxPortfolioGrossMicros = isV60
    ? paperLimits.maxGrossExposureMicros
    : weightLimit(portfolioRiskPolicy.maxPortfolioGrossWeightBps)
  const maxPortfolioNetMicros = isV60
    ? paperLimits.maxNetExposureMicros
    : weightLimit(portfolioRiskPolicy.maxPortfolioNetDirectionalWeightBps)
  const remainingGrossMicros =
    maxPortfolioGrossMicros > heldGrossMicros ? maxPortfolioGrossMicros - heldGrossMicros : 0n
  const availableSharesFor = (
    direction: 'LONG' | 'SHORT',
    entryPriceMicros: bigint,
    stopPriceMicros: bigint,
    exposurePriceMicros = entryPriceMicros,
  ): bigint => {
    const netHeadroomMicros =
      direction === 'LONG'
        ? maxPortfolioNetMicros > heldNetMicros
          ? maxPortfolioNetMicros - heldNetMicros
          : 0n
        : maxPortfolioNetMicros + heldNetMicros > 0n
          ? maxPortfolioNetMicros + heldNetMicros
          : 0n
    const bpNotionalHeadroomMicros =
      buyingPowerMicros <= 0n ? 0n : direction === 'SHORT' ? (buyingPowerMicros * 2n) / 3n : buyingPowerMicros
    const grossNetHeadroomMicros = remainingGrossMicros < netHeadroomMicros ? remainingGrossMicros : netHeadroomMicros
    const baseExposureHeadroomMicros =
      grossNetHeadroomMicros < bpNotionalHeadroomMicros ? grossNetHeadroomMicros : bpNotionalHeadroomMicros
    const exposureHeadroomMicros =
      maxSymbolExposureMicros !== undefined && maxSymbolExposureMicros < baseExposureHeadroomMicros
        ? maxSymbolExposureMicros
        : baseExposureHeadroomMicros
    if (exposureHeadroomMicros <= 0n) return 0n
    const perShareRiskMicros =
      direction === 'SHORT' ? stopPriceMicros - entryPriceMicros : entryPriceMicros - stopPriceMicros
    if (perShareRiskMicros <= 0n || entryPriceMicros <= 0n || exposurePriceMicros < entryPriceMicros) return 0n
    const directionalRemainingOpenRisk = isV62
      ? (() => {
          const directionalHeld = direction === 'LONG' ? heldLongOpenRiskMicros : heldShortOpenRiskMicros
          return maxAggregateOpenRiskMicros > directionalHeld ? maxAggregateOpenRiskMicros - directionalHeld : 0n
        })()
      : remainingOpenRiskMicros
    const effectiveRiskMicros =
      isV60 && perOrderRiskBudgetMicros < directionalRemainingOpenRisk
        ? perOrderRiskBudgetMicros
        : directionalRemainingOpenRisk
    const maxRiskShares = effectiveRiskMicros / perShareRiskMicros
    // A discounted short limit increases stop loss, but must not buy more room against the higher bid.
    const maxExposureShares = exposureHeadroomMicros / exposurePriceMicros
    return maxRiskShares < maxExposureShares ? maxRiskShares : maxExposureShares
  }
  return {
    v52Concurrent,
    portfolioRiskPolicy,
    heldSymbols,
    equityMicros,
    buyingPowerMicros,
    heldGrossMicros,
    heldNetMicros,
    heldClusterDirectionCounts,
    heldOpenRiskMicros,
    perOrderRiskBudgetMicros,
    remainingOpenRiskMicros,
    sessionRiskBudgetMicros,
    remainingSessionRiskMicros,
    isTripleRisk: tripleRisk,
    maxPortfolioGrossMicros,
    maxPortfolioNetMicros,
    maxSymbolExposureMicros,
    remainingGrossMicros,
    availableSharesFor,
  }
}
