import { Result } from 'effect'

import { intradayAgeNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import { quantityScale } from '../quantity'
import type { XenonPlannedEnterOrder } from '../strategy/xenon-intraday-core/signals'
import { JevContractError } from './contract'
import {
  CrossAssetLeadLagSide,
  evaluateOvernightCrossMarketTransmission,
  type OvernightCrossMarketEvaluation,
  type OvernightCrossMarketObservation,
  type OvernightCrossMarketPolicy,
} from './cross-asset-alpha-signal'
import { entryCapacity } from './entry-capacity'
import type { reproduceJevCandidateObservation } from './observation'
import { JevPurpose } from './portfolio'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import { usesXenonJevSystemOneFilter } from './protocol-features'
import { jevTradeAnchoredQuoteExclusion } from './trading-signals'
import { tradeAnchoredEntryPolicyForProtocol } from './v47-equity-policy'
import { applyV59BasketHedgePolicy } from './v59-xenon-jev-questions'
import { fundV59Order } from './xenon-basket'
import { evaluateXenonPlanWithFullBasket } from './xenon-signals'

type Observation = Result.Result.Success<ReturnType<typeof reproduceJevCandidateObservation>>
const invalid = (message: string) => Result.fail(new JevContractError({ message }))

export interface ObservedOpeningOptions {
  readonly overnightCrossMarket?: OvernightCrossMarketObservation
  readonly overnightPolicy?: OvernightCrossMarketPolicy
}

export const planObservedOpening = (observation: Observation, options?: ObservedOpeningOptions) =>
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
    const basket = baseline.some((o) => o.tag.startsWith('F1_'))
      ? yield* evaluateXenonPlanWithFullBasket(observation, {
          graceMinutes: 2,
          eligibleF1Hedge: (order) => (pinned === undefined ? eligible(order) : order.symbol === pinned),
        })
      : original
    const candidates = basket.featureContexts.filter((ctx) => ctx.order.tag === 'F1_MEGA_HEDGE' || eligible(ctx.order))
    if (errors[0] !== undefined) return yield* Result.fail(errors[0])
    const available = new Set([...filledSymbols, ...candidates.map((ctx) => ctx.order.symbol)])
    const orders = basket.fullOriginatingOrders.filter(
      (o): o is XenonPlannedEnterOrder => o.action === 'ENTER' && available.has(o.symbol),
    )
    const paired =
      candidates.length > 0 && orders.some((o) => o.side === 'LONG') && orders.some((o) => o.side === 'SHORT')
    if (!paired) for (const ctx of candidates) rejected[ctx.order.symbol] = 'unpaired'
    const resolvedOrders = paired ? orders : []
    const overnightObs = options?.overnightCrossMarket
    let overnightTransmission: Readonly<Record<string, OvernightCrossMarketEvaluation>> | null = null
    if (overnightObs !== undefined) {
      const openMs = Date.parse(manifest.rangeStartAt)
      const bySymbol: Record<string, OvernightCrossMarketEvaluation> = {}
      for (const order of resolvedOrders) {
        const bar0 = snapshot.bars.find(
          (bar) => bar.symbol === order.symbol && bar.final && Date.parse(bar.eventAt) === openMs,
        )
        bySymbol[order.symbol] = evaluateOvernightCrossMarketTransmission({
          side: order.side === 'LONG' ? CrossAssetLeadLagSide.Long : CrossAssetLeadLagSide.Short,
          observation: {
            ...overnightObs,
            usRegularOpenAt: manifest.rangeStartAt,
            usOpenBar0930StartAt: bar0 === undefined ? null : bar0.eventAt,
          },
          ...(options?.overnightPolicy === undefined ? {} : { policy: options.overnightPolicy }),
        })
      }
      overnightTransmission = Object.freeze(bySymbol)
    }
    return {
      observation,
      baseline,
      basket,
      filledSymbols,
      rejected,
      orders: resolvedOrders,
      contexts: paired ? candidates : [],
      hedge: paired ? (orders.find((o) => o.tag === 'F1_MEGA_HEDGE')?.symbol ?? null) : null,
      overnightTransmission,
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
    let net = heldNetMicros
    let gross = 0n
    let buyingPower = 0n
    let risk = 0n
    let hedgeNet = 0n
    for (const order of final.admittedOrders) {
      const { symbol, side } = order
      if (held.has(symbol)) {
        if (symbol === hedge) {
          const position = observation.portfolio.brokerState.positions.find((p) => p.symbol === symbol)
          if (position === undefined) return rejectBasket('missing_fill')
          hedgeNet = abs(BigInt(position.marketValueMicros)) * (side === 'SHORT' ? -1n : 1n)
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
      net += signed
      gross += notional
      if (notional * 10_000n > capacity.equityMicros * BigInt(portfolioRiskPolicy.maxPerPositionWeightBps))
        return rejectBasket('position_capacity')
      buyingPower +=
        'collateralMicros' in leg.exitPlan
          ? BigInt(leg.exitPlan.collateralMicros)
          : BigInt(leg.exitPlan.acquisitionCostMicros)
      const loss =
        'estimatedStopPnlMicros' in leg.exitPlan
          ? -BigInt(leg.exitPlan.estimatedStopPnlMicros)
          : BigInt(leg.exitPlan.acquisitionCostMicros) - BigInt(leg.exitPlan.estimatedStopNetMicros)
      risk += loss > 0n ? loss : 0n
      if (symbol === hedge) hedgeNet = signed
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
    if (hedge !== null && funded.length > 0 && abs(net) >= abs(net - hedgeNet))
      return rejectBasket('hedge_does_not_reduce_net')
    return { funded, rejected }
  })
