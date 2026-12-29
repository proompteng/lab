import { Result } from 'effect'

import { canSelectXenonTripleRisk, resolveXenonRiskScaleSelection } from './protocol-schema'
import { cappedMicros, xenonPaperEntryLimits } from './xenon-capital'
import { OrderSide, OrderStatus, OrderType } from '../execution/contracts'
import type { BaynFeatureFlags } from '../feature-flags/catalog'
import { quantityScale } from '../quantity'
import { jevExitLimitValue } from './liquidation-economics'
import { JevPurpose, type JevPortfolio } from './portfolio'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import type { JevProtocolMaterial } from './protocol'
import { isJevProtocolV60, isJevProtocolV52OrNewer } from './protocol-features'
import { shortCoverCostMicros } from './short-entry'
import { portfolioRiskPolicyForProtocol } from './v47-equity-policy'

const conservativeHeldStopExitFeesMicros = (input: {
  readonly protocol: JevProtocolMaterial
  readonly symbol: string
  readonly direction: 'LONG' | 'SHORT'
  readonly feeAt: string
  readonly quantityAtoms: bigint
  readonly stopLimitPriceMicros: bigint
}): bigint | null => {
  if (input.quantityAtoms <= 0n || input.stopLimitPriceMicros <= 0n) return null
  if (input.direction === 'LONG') {
    const exit = jevExitLimitValue({
      protocol: input.protocol,
      symbol: input.symbol,
      feeAt: input.feeAt,
      quantityAtoms: input.quantityAtoms,
      limitPriceMicros: input.stopLimitPriceMicros,
    })
    return Result.isSuccess(exit) ? exit.success.proceedsMicros - exit.success.conservativeNetMicros : null
  }
  const coverCost = shortCoverCostMicros({
    protocol: input.protocol,
    symbol: input.symbol,
    feeAt: input.feeAt,
    quantityAtoms: input.quantityAtoms,
    priceMicros: input.stopLimitPriceMicros,
  })
  if (Result.isFailure(coverCost)) return null
  const coverNotional = (input.quantityAtoms * input.stopLimitPriceMicros + quantityScale - 1n) / quantityScale
  return coverCost.success > coverNotional ? coverCost.success - coverNotional : 0n
}

const isNonTerminalOrderStatus = (status: OrderStatus): boolean =>
  status === OrderStatus.New || status === OrderStatus.Pending || status === OrderStatus.PartiallyFilled

const isWorkingOrderStatus = (status: OrderStatus): boolean =>
  status === OrderStatus.New || status === OrderStatus.PartiallyFilled

const remainingOrderAtoms = (order: {
  readonly quantityAtoms?: string | undefined
  readonly filledQuantityAtoms: string
}): bigint | null => {
  if (order.quantityAtoms === undefined) return null
  const qty = BigInt(order.quantityAtoms)
  const filled = BigInt(order.filledQuantityAtoms)
  if (qty <= 0n || filled < 0n || filled > qty) return null
  return qty - filled
}

const consumeV60StopProtection = <
  T extends {
    readonly brokerOrderId: string
    readonly symbol: string
    readonly side: OrderSide
    readonly orderType: OrderType
    readonly status: OrderStatus
    readonly parentBrokerOrderId?: string | undefined
    readonly quantityAtoms?: string | undefined
    readonly filledQuantityAtoms: string
  },
>(
  stop: T,
  outstanding: Map<string, T>,
): boolean => {
  const stopRemaining = remainingOrderAtoms(stop)
  if (stopRemaining === null || stopRemaining <= 0n) return false
  const parent = stop.parentBrokerOrderId
  let sibling: T | undefined
  if (parent !== undefined) {
    for (const other of outstanding.values()) {
      if (
        other.brokerOrderId !== stop.brokerOrderId &&
        other.symbol === stop.symbol &&
        other.side === stop.side &&
        other.orderType === OrderType.Limit &&
        (other.parentBrokerOrderId === parent ||
          (other.parentBrokerOrderId === undefined && other.brokerOrderId === parent)) &&
        isWorkingOrderStatus(other.status) &&
        remainingOrderAtoms(other) === stopRemaining
      ) {
        sibling = other
        break
      }
    }
  }
  if (!isWorkingOrderStatus(stop.status) && !(stop.status === OrderStatus.Pending && sibling !== undefined)) return false
  if (sibling !== undefined) outstanding.delete(sibling.brokerOrderId)
  return outstanding.delete(stop.brokerOrderId)
}

export const entryCapacity = (
  observation: {
    readonly protocol: JevProtocolMaterial
    readonly portfolio?: JevPortfolio
  },
  options?: { readonly featureFlags?: BaynFeatureFlags },
) => {
  const v52Concurrent = isJevProtocolV52OrNewer(observation.protocol)
  const isV60 = isJevProtocolV60(observation.protocol)
  const riskScale = resolveXenonRiskScaleSelection(observation.protocol, options?.featureFlags?.xenonTripleRisk)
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
  const perOrderRiskBudgetMicros =
    equityMicros > 0n ? (equityMicros * BigInt(riskScale.entryRiskBudgetBps)) / 10_000n : 0n
  let heldGrossMicros = 0n
  let heldNetMicros = 0n
  let heldOpenRiskMicros = 0n
  const heldClusterDirectionCounts = new Map<string, number>()
  if (v52Concurrent && equityMicros > 0n) {
    const openOrders = observation.portfolio?.brokerState.orders ?? []
    const feeAt =
      observation.portfolio?.brokerState.positionsObservedAt ?? observation.portfolio?.brokerState.account.observedAt
    const outstanding = new Map<string, (typeof openOrders)[number]>()
    if (isV60) {
      for (const order of openOrders) {
        if (!isNonTerminalOrderStatus(order.status)) continue
        if (outstanding.has(order.brokerOrderId)) return null
        outstanding.set(order.brokerOrderId, order)
      }
    }
    for (const position of heldPositions) {
      const mv = BigInt(position.marketValueMicros)
      const absMv = mv < 0n ? -mv : mv
      const qtyAtoms = BigInt(position.quantityAtoms)
      const absQty = qtyAtoms < 0n ? -qtyAtoms : qtyAtoms
      const direction = qtyAtoms < 0n ? 'SHORT' : 'LONG'
      const expectedExitSide = direction === 'SHORT' ? OrderSide.Buy : OrderSide.Sell
      heldGrossMicros += absMv
      heldNetMicros += direction === 'SHORT' ? -absMv : absMv

      let coveredAtoms = 0n
      let remainingCoveredRiskMicros = 0n
      if (isV60) {
        let hasOutstandingForSymbol = false
        for (const order of outstanding.values()) {
          if (order.symbol === position.symbol) {
            hasOutstandingForSymbol = true
            break
          }
        }
        if (hasOutstandingForSymbol) {
          const markMicros = BigInt(position.marketPriceMicros)
          if (markMicros <= 0n || feeAt === undefined) return null
          const groups = new Set<string>()
          for (const order of [...outstanding.values()]) {
            if (
              order.symbol !== position.symbol ||
              order.side !== expectedExitSide ||
              order.orderType !== OrderType.StopLimit
            ) {
              continue
            }
            const group = order.parentBrokerOrderId ?? order.brokerOrderId
            const remainingAtoms = remainingOrderAtoms(order)
            if (
              remainingAtoms === null ||
              remainingAtoms <= 0n ||
              groups.has(group) ||
              !consumeV60StopProtection(order, outstanding) ||
              order.stopPriceMicros === undefined ||
              order.stopPriceMicros === null ||
              order.limitPriceMicros === undefined ||
              order.limitPriceMicros === null
            ) {
              return null
            }
            const stopPriceMicros = BigInt(order.stopPriceMicros)
            const stopLimitMicros = BigInt(order.limitPriceMicros)
            const properlyOrdered =
              stopPriceMicros > 0n &&
              stopLimitMicros > 0n &&
              (direction === 'SHORT' ? stopLimitMicros >= stopPriceMicros : stopLimitMicros <= stopPriceMicros)
            if (!properlyOrdered) return null
            const perShareRisk = direction === 'SHORT' ? stopLimitMicros - markMicros : markMicros - stopLimitMicros
            if (perShareRisk <= 0n) return null
            groups.add(group)
            coveredAtoms += remainingAtoms
            const priceRiskMicros = (remainingAtoms * perShareRisk + quantityScale - 1n) / quantityScale
            const exitFeesMicros = conservativeHeldStopExitFeesMicros({
              protocol: observation.protocol,
              symbol: position.symbol,
              direction,
              feeAt,
              quantityAtoms: remainingAtoms,
              stopLimitPriceMicros: stopLimitMicros,
            })
            if (exitFeesMicros === null) return null
            remainingCoveredRiskMicros += priceRiskMicros + exitFeesMicros
          }
          if (coveredAtoms !== absQty) return null
        }
      } else {
        const activeStopOrders = openOrders.filter(
          (order) =>
            order.symbol === position.symbol &&
            order.side === expectedExitSide &&
            order.orderType === OrderType.StopLimit &&
            isNonTerminalOrderStatus(order.status),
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
          const allocUnderwaterLossMicros =
            underwaterLossMicros > 0n ? (underwaterLossMicros * allocAtoms) / absQty : 0n
          if (allocEntryRiskMicros > allocUnderwaterLossMicros) {
            remainingCoveredRiskMicros += allocEntryRiskMicros - allocUnderwaterLossMicros
          }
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
    if (isV60 && outstanding.size > 0) return null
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
  const paperLimits = isV60 ? xenonPaperEntryLimits(equityMicros, tripleRisk) : undefined
  const maxSymbolExposureMicros =
    paperLimits === undefined
      ? undefined
      : cappedMicros(paperLimits.maxOrderNotionalMicros, paperLimits.maxSymbolExposureMicros)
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
    const baseExposureHeadroomMicros =
      grossNetHeadroomMicros < bpNotionalHeadroomMicros ? grossNetHeadroomMicros : bpNotionalHeadroomMicros
    const exposureHeadroomMicros =
      maxSymbolExposureMicros !== undefined && maxSymbolExposureMicros < baseExposureHeadroomMicros
        ? maxSymbolExposureMicros
        : baseExposureHeadroomMicros
    if (exposureHeadroomMicros <= 0n) return 0n
    const perShareRiskMicros =
      direction === 'SHORT' ? stopPriceMicros - entryPriceMicros : entryPriceMicros - stopPriceMicros
    if (perShareRiskMicros <= 0n || entryPriceMicros <= 0n) return 0n
    const effectiveRiskMicros =
      isV60 && perOrderRiskBudgetMicros < remainingOpenRiskMicros ? perOrderRiskBudgetMicros : remainingOpenRiskMicros
    const maxRiskShares = effectiveRiskMicros / perShareRiskMicros
    const maxExposureShares = exposureHeadroomMicros / entryPriceMicros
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
    maxPortfolioGrossMicros,
    maxPortfolioNetMicros,
    maxSymbolExposureMicros,
    remainingGrossMicros,
    availableSharesFor,
  }
}
