import { canSelectXenonTripleRisk } from './protocol-schema'
import { xenonPaperEntryLimits } from './xenon-capital'
import { OrderSide, OrderStatus, OrderType } from '../execution/contracts'
import type { BaynFeatureFlags } from '../feature-flags/catalog'
import { JevPurpose, type JevPortfolio } from './portfolio'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import type { JevProtocolMaterial } from './protocol'
import { isJevProtocolV60, isJevProtocolV52OrNewer } from './protocol-features'
import { portfolioRiskPolicyForProtocol } from './v47-equity-policy'

export const entryCapacity = (
  observation: {
    readonly protocol: JevProtocolMaterial
    readonly portfolio?: JevPortfolio
  },
  options?: { readonly featureFlags?: BaynFeatureFlags },
) => {
  const v52Concurrent = isJevProtocolV52OrNewer(observation.protocol)
  const tripleRisk = options?.featureFlags?.xenonTripleRisk === true && canSelectXenonTripleRisk(observation.protocol)
  const portfolioRiskPolicy = portfolioRiskPolicyForProtocol(observation.protocol, tripleRisk)
  const heldPositions =
    v52Concurrent && observation.portfolio?.purpose === JevPurpose.Entry
      ? observation.portfolio.brokerState.positions.filter((position) => BigInt(position.quantityAtoms) !== 0n)
      : []
  const heldSymbols = new Set(heldPositions.map((position) => position.symbol))
  const openPositions = heldSymbols.size
  if (v52Concurrent && openPositions >= observation.protocol.maximumPositions) {
    return null
  }
  const equityMicros =
    v52Concurrent && observation.portfolio?.purpose === JevPurpose.Entry
      ? BigInt(observation.portfolio.brokerState.account.equityMicros)
      : 0n
  const buyingPowerMicros =
    v52Concurrent && observation.portfolio?.purpose === JevPurpose.Entry
      ? BigInt(observation.portfolio.brokerState.account.buyingPowerMicros)
      : 0n
  let heldGrossMicros = 0n
  let heldNetMicros = 0n
  let heldOpenRiskMicros = 0n
  const heldClusterDirectionCounts = new Map<string, number>()
  if (v52Concurrent && equityMicros > 0n) {
    const openOrders = observation.portfolio?.brokerState.orders ?? []
    for (const position of heldPositions) {
      const mv = BigInt(position.marketValueMicros)
      const absMv = mv < 0n ? -mv : mv
      const qtyAtoms = BigInt(position.quantityAtoms)
      const absQty = qtyAtoms < 0n ? -qtyAtoms : qtyAtoms
      const direction = qtyAtoms < 0n ? 'SHORT' : 'LONG'
      const expectedExitSide = direction === 'SHORT' ? OrderSide.Buy : OrderSide.Sell
      heldGrossMicros += absMv
      heldNetMicros += direction === 'SHORT' ? -absMv : absMv
      const avgEntryMicros = BigInt(position.averageEntryPriceMicros)
      const matchingStops = openOrders
        .filter(
          (order) =>
            order.symbol === position.symbol &&
            order.side === expectedExitSide &&
            order.orderType === OrderType.StopLimit &&
            (order.status === OrderStatus.New ||
              order.status === OrderStatus.Pending ||
              order.status === OrderStatus.PartiallyFilled),
        )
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
      let coveredAtoms = 0n
      let remainingCoveredRiskMicros = 0n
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
      const cluster = portfolioRiskClusterForSymbol(position.symbol)
      if (cluster !== undefined) {
        const key = `${cluster}:${direction}`
        heldClusterDirectionCounts.set(key, (heldClusterDirectionCounts.get(key) ?? 0) + 1)
      }
    }
  }
  const maxAggregateOpenRiskMicros =
    v52Concurrent && equityMicros > 0n
      ? (equityMicros * BigInt(portfolioRiskPolicy.maxAggregateOpenRiskBps)) / 10_000n
      : 0n
  const remainingOpenRiskMicros =
    v52Concurrent && equityMicros > 0n
      ? maxAggregateOpenRiskMicros > heldOpenRiskMicros
        ? maxAggregateOpenRiskMicros - heldOpenRiskMicros
        : 0n
      : 0n
  if (v52Concurrent && equityMicros > 0n && remainingOpenRiskMicros <= 0n) {
    return null
  }
  const paperLimits = isJevProtocolV60(observation.protocol)
    ? xenonPaperEntryLimits(equityMicros, tripleRisk)
    : undefined
  const maxPortfolioGrossMicros =
    paperLimits?.maxGrossExposureMicros ??
    (v52Concurrent && equityMicros > 0n
      ? (equityMicros * BigInt(portfolioRiskPolicy.maxPortfolioGrossWeightBps)) / 10_000n
      : 0n)
  const maxPortfolioNetMicros =
    paperLimits?.maxNetExposureMicros ??
    (v52Concurrent && equityMicros > 0n
      ? (equityMicros * BigInt(portfolioRiskPolicy.maxPortfolioNetDirectionalWeightBps)) / 10_000n
      : 0n)
  const remainingGrossMicros =
    v52Concurrent && equityMicros > 0n
      ? maxPortfolioGrossMicros > heldGrossMicros
        ? maxPortfolioGrossMicros - heldGrossMicros
        : 0n
      : 0n
  const availableSharesFor = (
    direction: 'LONG' | 'SHORT',
    entryPriceMicros: bigint,
    stopPriceMicros: bigint,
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
    const exposureHeadroomMicros =
      grossNetHeadroomMicros < bpNotionalHeadroomMicros ? grossNetHeadroomMicros : bpNotionalHeadroomMicros
    if (exposureHeadroomMicros <= 0n) return 0n
    const perShareRiskMicros =
      direction === 'SHORT' ? stopPriceMicros - entryPriceMicros : entryPriceMicros - stopPriceMicros
    if (perShareRiskMicros <= 0n || entryPriceMicros <= 0n) return 0n
    const maxRiskShares = remainingOpenRiskMicros / perShareRiskMicros
    const maxExposureShares = exposureHeadroomMicros / entryPriceMicros
    return maxRiskShares < maxExposureShares ? maxRiskShares : maxExposureShares
  }
  return {
    v52Concurrent,
    portfolioRiskPolicy,
    heldSymbols,
    equityMicros,
    buyingPowerMicros,
    heldNetMicros,
    heldClusterDirectionCounts,
    remainingOpenRiskMicros,
    maxPortfolioNetMicros,
    remainingGrossMicros,
    availableSharesFor,
  }
}
