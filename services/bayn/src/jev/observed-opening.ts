import { Result } from 'effect'

import { intradayAgeNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import { quantityScale } from '../quantity'
import { defaultXenonIntradayCorePolicy } from '../strategy/xenon-intraday-core/policy'
import { usdToNotionalMicros, type XenonPlannedEnterOrder } from '../strategy/xenon-intraday-core/signals'
import { evaluateFundedF1Pair } from '../strategy/xenon-intraday-core/opening-pair-economics'
import { JevContractError } from './contract'
import { entryCapacity } from './entry-capacity'
import type { reproduceJevCandidateObservation } from './observation'
import { JevPurpose } from './portfolio'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import { usesXenonJevSystemOneFilter } from './protocol-features'
import { incumbentFamilyForTag, requireIncumbentLeg } from './setups/incumbent-metadata'
import { jevTradeAnchoredQuoteExclusion } from './trading-signals'
import { tradeAnchoredEntryPolicyForProtocol } from './v47-equity-policy'
import { applyV59BasketHedgePolicy } from './v59-xenon-jev-questions'
import { fundV59Order } from './xenon-basket'
import { evaluateXenonPlanWithFullBasket } from './xenon-signals'

type Observation = Result.Result.Success<ReturnType<typeof reproduceJevCandidateObservation>>
const invalid = (message: string) => Result.fail(new JevContractError({ message }))

export const planObservedOpening = (observation: Observation) =>
  Result.gen(function* () {
    const { protocol, portfolio, snapshot, xenonFilledSymbols: filledSymbols = [] } = observation
    const { manifest } = snapshot
    const minute = (Date.parse(manifest.rangeEndAt) - Date.parse(manifest.rangeStartAt)) / 60_000 - 1
    if (portfolio.purpose !== JevPurpose.Entry || !usesXenonJevSystemOneFilter(protocol) || minute < 1 || minute > 3)
      return yield* invalid('Expected an opening Xenon Jev entry or its two-minute grace period')
    const original = yield* evaluateXenonPlanWithFullBasket(observation, { graceMinutes: 2 })
    const baseline = original.fullOriginatingOrders.filter((o): o is XenonPlannedEnterOrder => o.action === 'ENTER')
    const capacity = entryCapacity(observation)
    const pinned = filledSymbols.find((symbol) => portfolioRiskClusterForSymbol(symbol) === 'MEGACAP_TECH')
    const rejected: Record<string, string> = {}
    const exclusion = (order: XenonPlannedEnterOrder) =>
      Result.gen(function* () {
        const { symbol } = order
        if (capacity === null || capacity.heldSymbols.has(symbol)) return 'occupied'
        const excluded = manifest.candidateExclusions?.find((entry) => entry.symbol === symbol)
        if (excluded !== undefined) return excluded.reason
        if (manifest.candidateSymbols?.includes(symbol) !== true) return 'outside_universe'
        const quote = snapshot.latestQuotes[symbol]
        if (quote === undefined) return 'missing_quote'
        const age = intradayAgeNanos(manifest.observedAt, quote.eventAt)
        if (age < 0n || age > millisecondsAsNanos(manifest.maximumQuoteAgeMs)) return 'stale_quote'
        const reason = yield* jevTradeAnchoredQuoteExclusion({
          snapshot,
          symbol,
          policy: tradeAnchoredEntryPolicyForProtocol(protocol),
        })
        if (reason !== null) return reason
        return (yield* fundV59Order(observation, capacity, order)) === null ? 'unfunded' : null
      })
    const errors: JevContractError[] = []
    const eligible = (order: XenonPlannedEnterOrder) => {
      const reason = exclusion(order)
      if (Result.isFailure(reason)) {
        errors.push(
          new JevContractError({
            message: 'Cannot verify opening eligibility for ' + order.symbol,
            cause: reason.failure,
          }),
        )
        return false
      }
      if (reason.success === null) return true
      rejected[order.symbol] = reason.success
      return false
    }
    const basket = baseline.some((o) => incumbentFamilyForTag(o.tag) === 'OPENING_DIRECTIONAL')
      ? yield* evaluateXenonPlanWithFullBasket(observation, {
          graceMinutes: 2,
          eligibleF1Hedge: (order) => (pinned === undefined ? eligible(order) : order.symbol === pinned),
        })
      : original
    const candidates = basket.featureContexts.filter(
      (ctx) => requireIncumbentLeg(ctx.order.tag).isHedgeLeg || eligible(ctx.order),
    )
    if (errors[0] !== undefined) return yield* Result.fail(errors[0])
    const available = new Set([...filledSymbols, ...candidates.map((ctx) => ctx.order.symbol)])
    const orders = basket.fullOriginatingOrders.filter(
      (o): o is XenonPlannedEnterOrder => o.action === 'ENTER' && available.has(o.symbol),
    )
    const paired =
      candidates.length > 0 && orders.some((o) => o.side === 'LONG') && orders.some((o) => o.side === 'SHORT')
    if (!paired) for (const ctx of candidates) rejected[ctx.order.symbol] = 'unpaired'
    return {
      observation,
      baseline,
      basket,
      filledSymbols,
      rejected,
      orders: paired ? orders : [],
      contexts: paired ? candidates : [],
      hedge: paired ? (orders.find((o) => requireIncumbentLeg(o.tag).isHedgeLeg)?.symbol ?? null) : null,
    }
  })

export type ObservedOpeningPlan = Result.Result.Success<ReturnType<typeof planObservedOpening>>

export interface ObservedOpeningLeg {
  readonly order: XenonPlannedEnterOrder
  readonly quantityAtoms: string
  readonly entryPriceMicros: string
}

const abs = (value: bigint) => (value < 0n ? -value : value)

export const fundObservedOpening = (plan: ObservedOpeningPlan, admitted: ReadonlySet<string>) =>
  Result.gen(function* () {
    const { observation, basket, contexts, filledSymbols, hedge } = plan
    const bySymbol = new Map(contexts.map((ctx) => [ctx.order.symbol, ctx]))
    for (const symbol of admitted)
      if (!bySymbol.has(symbol)) return yield* invalid('Admission outside the observed opening candidates')
    const rejected = { ...plan.rejected }
    const funded: ObservedOpeningLeg[] = []
    const capacity = entryCapacity(observation)
    if (capacity === null || contexts.length === 0) return { funded, rejected }
    const held = new Set(filledSymbols)
    const decisionsBySymbol = Object.fromEntries(
      plan.orders.map(({ symbol }) => [
        symbol,
        {
          admitted: held.has(symbol) || admitted.has(symbol),
          rejectionReason: null,
          compositeQualityMicros: held.has(symbol) ? 1n : 0n,
        },
      ]),
    )
    const final = applyV59BasketHedgePolicy({
      orders: basket.fullOriginatingOrders,
      decisionsBySymbol,
      mode: 'STRICT_HEDGE_PRESERVING',
      equityMicros: capacity.equityMicros,
      ...(held.size > 0 ? { reconciledFills: held } : {}),
    })
    for (const [symbol, reason] of Object.entries(final.droppedReasons)) rejected[symbol] ??= reason
    const rejectBasket = (reason: string): { funded: ObservedOpeningLeg[]; rejected: Record<string, string> } => {
      for (const { symbol } of final.admittedOrders) if (!held.has(symbol)) rejected[symbol] = reason
      return { funded: [], rejected }
    }
    if (filledSymbols.some((s) => !final.admittedOrders.some((o) => o.symbol === s)))
      return rejectBasket('unpaired_fill')
    const { heldNetMicros, portfolioRiskPolicy } = capacity
    const counts = new Map(capacity.heldClusterDirectionCounts)
    const f1MinOrderNotionalMicros = usdToNotionalMicros(defaultXenonIntradayCorePolicy.minOrderNotionalUsd)
    let net = heldNetMicros
    let gross = 0n
    let buyingPower = 0n
    let risk = 0n
    let basketHedgeNet = 0n
    let basketDirNet = 0n
    let basketHedgeExposure = 0n
    let basketDirExposure = 0n
    let unfilledHedgeNotional: bigint | undefined
    for (const order of final.admittedOrders) {
      const { symbol, side } = order
      if (held.has(symbol)) {
        const position = observation.portfolio.brokerState.positions.find((p) => p.symbol === symbol)
        if (position === undefined) return rejectBasket('missing_fill')
        const qty = BigInt(position.quantityAtoms)
        if (qty === 0n || (side === 'SHORT' ? qty > 0n : qty < 0n)) return rejectBasket('wrong_side_fill')
        const absMv = abs(BigInt(position.marketValueMicros))
        const signedMv = absMv * (side === 'SHORT' ? -1n : 1n)
        if (symbol === hedge) {
          basketHedgeNet += signedMv
          basketHedgeExposure += absMv
        } else {
          basketDirNet += signedMv
          basketDirExposure += absMv
        }
        continue
      }
      const context = bySymbol.get(symbol)
      if (context === undefined) return rejectBasket('missing_context')
      const leg = yield* fundV59Order(observation, capacity, order, context)
      if (leg === null) return rejectBasket('unfunded')
      const { levels, maximumQuantityAtoms: quantityAtoms } = leg.exitPlan
      const entryPriceMicros =
        'minimumEntryPriceMicros' in levels ? levels.minimumEntryPriceMicros : levels.maximumEntryPriceMicros
      const shares = BigInt(quantityAtoms) / quantityScale
      const notional = shares * BigInt(entryPriceMicros)
      const signed = side === 'SHORT' ? -notional : notional
      const legMaxExposure =
        leg.conservativeEconomics !== undefined && leg.conservativeEconomics.exposureNotionalMicros > notional
          ? leg.conservativeEconomics.exposureNotionalMicros
          : notional
      const touchNotional = leg.touchPriceMicros !== undefined ? shares * leg.touchPriceMicros : notional
      const legMinExposure = touchNotional < notional ? touchNotional : notional
      net += signed
      gross += notional
      if (notional * 10_000n > capacity.equityMicros * BigInt(portfolioRiskPolicy.maxPerPositionWeightBps))
        return rejectBasket('position_capacity')
      buyingPower +=
        'collateralMicros' in leg.exitPlan
          ? BigInt(leg.exitPlan.collateralMicros) +
            (notional > BigInt(leg.exitPlan.saleNetProceedsMicros)
              ? notional - BigInt(leg.exitPlan.saleNetProceedsMicros)
              : 0n)
          : BigInt(leg.exitPlan.acquisitionCostMicros)
      const loss =
        'estimatedStopPnlMicros' in leg.exitPlan
          ? -BigInt(leg.exitPlan.estimatedStopPnlMicros)
          : BigInt(leg.exitPlan.acquisitionCostMicros) - BigInt(leg.exitPlan.estimatedStopNetMicros)
      risk += loss > 0n ? loss : 0n
      if (symbol === hedge) {
        basketHedgeNet += signed
        basketHedgeExposure += legMaxExposure
        unfilledHedgeNotional = notional
      } else {
        basketDirNet += signed
        basketDirExposure += legMinExposure
      }
      const cluster = portfolioRiskClusterForSymbol(symbol)
      if (cluster === undefined) return rejectBasket('unknown_cluster')
      const key = cluster + ':' + side
      const count = (counts.get(key) ?? 0) + 1
      if (count > portfolioRiskPolicy.maxSameDirectionPerCluster) return rejectBasket('cluster_capacity')
      counts.set(key, count)
      funded.push({ order, quantityAtoms, entryPriceMicros })
    }
    if (
      gross > capacity.remainingGrossMicros ||
      abs(net) > capacity.maxPortfolioNetMicros ||
      risk > capacity.remainingOpenRiskMicros ||
      buyingPower > capacity.buyingPowerMicros ||
      capacity.heldSymbols.size + funded.length > observation.protocol.maximumPositions
    )
      return rejectBasket('basket_capacity')
    if (hedge !== null && funded.length > 0) {
      const hedgeOrder = final.admittedOrders.find((o) => o.symbol === hedge)
      const dirOrders = final.admittedOrders.filter((o) => o.symbol !== hedge)
      const dirSide = dirOrders[0]?.side
      const sameDirSide = dirSide !== undefined && dirOrders.every((o) => o.side === dirSide)
      const hedgeSignOk =
        hedgeOrder !== undefined && (hedgeOrder.side === 'SHORT' ? basketHedgeNet < 0n : basketHedgeNet > 0n)
      const dirSignOk = dirSide !== undefined && (dirSide === 'SHORT' ? basketDirNet < 0n : basketDirNet > 0n)
      const pairOk =
        hedgeOrder !== undefined &&
        dirSide !== undefined &&
        sameDirSide &&
        hedgeSignOk &&
        dirSignOk &&
        evaluateFundedF1Pair({
          hedgeSide: hedgeOrder.side,
          dirSide,
          hedgeNotionalMicros: abs(basketHedgeNet),
          dirNotionalMicros: abs(basketDirNet),
          hedgeExposureNotionalMicros: basketHedgeExposure,
          dirExposureNotionalMicros: basketDirExposure,
          ...(unfilledHedgeNotional === undefined
            ? {}
            : {
                unfilledHedgeNotionalMicros: unfilledHedgeNotional,
                minOrderNotionalMicros: f1MinOrderNotionalMicros,
              }),
        }).admitted
      if (!pairOk || abs(basketDirNet + basketHedgeNet) >= abs(basketDirNet))
        return rejectBasket('hedge_does_not_reduce_net')
    }
    return { funded, rejected }
  })
