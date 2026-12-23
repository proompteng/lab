import { Result } from 'effect'
import { v59EquityPolicyHash } from './protocol-schema'
import {
  applyV59BasketHedgePolicy,
  evaluateV59XenonJevFilter,
  type V59XenonFilterDecision,
  type V59XenonJevRequest,
} from './v59-xenon-jev-questions'
import type { entryCapacity } from './entry-capacity'
import type { evaluateXenonPlanWithFullBasket, XenonCandidateFeatureContext } from './xenon-signals'
import { fundXenonEntry, type FundedXenonEntry, type XenonFundingObservation } from './xenon-orders'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import { isTradeAnchoredEntryPolicyV2 } from './trade-anchored-entry'
import { shortLiquidityGatePolicyForProtocol, tradeAnchoredEntryPolicyForProtocol } from './v47-equity-policy'

type Capacity = NonNullable<ReturnType<typeof entryCapacity>>

export const fundV59Order = (
  observation: XenonFundingObservation,
  capacity: Capacity,
  order: XenonCandidateFeatureContext['order'],
  ctx?: XenonCandidateFeatureContext,
) => {
  const cluster = portfolioRiskClusterForSymbol(order.symbol)
  if (
    cluster !== undefined &&
    (capacity.heldClusterDirectionCounts.get(`${cluster}:${order.side}`) ?? 0) >=
      capacity.portfolioRiskPolicy.maxSameDirectionPerCluster
  )
    return Result.succeed(null)
  const shortLiquidityGatePolicy = shortLiquidityGatePolicyForProtocol(observation.protocol)
  const tradeAnchoredPolicy = tradeAnchoredEntryPolicyForProtocol(observation.protocol)
  return fundXenonEntry(observation, order, capacity.availableSharesFor, {
    executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
    ...(ctx === undefined
      ? {}
      : {
          minute: ctx.signalMinute,
          originatingMinute: ctx.originatingMinute,
          originatingBarCloseMicros: ctx.originatingBarCloseMicros,
        }),
    ...(shortLiquidityGatePolicy === undefined ? {} : { shortLiquidityGatePolicy }),
    ...(isTradeAnchoredEntryPolicyV2(tradeAnchoredPolicy) ? { tradeAnchoredEntryPolicy: tradeAnchoredPolicy } : {}),
  })
}

export const selectFundedXenonBasket = (
  observation: XenonFundingObservation & { readonly xenonFilledSymbols?: readonly string[] },
  capacity: Capacity,
  plan: Result.Result.Success<ReturnType<typeof evaluateXenonPlanWithFullBasket>>,
  lookup: (symbol: string) => { readonly request: V59XenonJevRequest; readonly rawResponse: unknown } | undefined,
) =>
  Result.gen(function* () {
    const { equityMicros, heldSymbols } = capacity
    const entryPlanRejections: Record<string, 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS' | 'NO_FUNDED_CANDIDATES'> = {}
    const contextBySymbol = new Map(plan.featureContexts.map((ctx) => [ctx.order.symbol, ctx]))
    const filledSet = new Set(observation.xenonFilledSymbols ?? [])
    const heldDirectionBySymbol = new Map<string, 'LONG' | 'SHORT'>()
    for (const position of observation.portfolio?.brokerState.positions ?? []) {
      const qty = BigInt(position.quantityAtoms)
      if (qty !== 0n) heldDirectionBySymbol.set(position.symbol, qty > 0n ? 'LONG' : 'SHORT')
    }
    const decisionsBySymbol: Record<string, V59XenonFilterDecision> = {}

    for (const order of plan.fullOriginatingOrders) {
      if (order.action !== 'ENTER') continue
      const { tag } = order
      if (filledSet.has(order.symbol) || heldDirectionBySymbol.get(order.symbol) === order.side) {
        decisionsBySymbol[order.symbol] = {
          symbol: order.symbol,
          tag,
          side: order.side,
          admitted: true,
          rejectionReason: null,
          tier: 'STANDARD_CONVICTION',
          catalystBand: 'YES',
          excursionBand: 'YES',
          redFlagBand: 'NO',
          maxRedFlagMicros: 0n,
          maxScoreLowerTailMicros: 0n,
          compositeQualityMicros: 1_000_000n,
        }
        continue
      }
      const failClosed = (): V59XenonFilterDecision => ({
        symbol: order.symbol,
        tag,
        side: order.side,
        admitted: false,
        rejectionReason: 'FAIL_CLOSED_API_ERROR',
        tier: null,
        catalystBand: 'NO',
        excursionBand: 'NO',
        redFlagBand: 'YES',
        maxRedFlagMicros: 1_000_000n,
        maxScoreLowerTailMicros: 1_000_000n,
        compositeQualityMicros: 0n,
      })
      const inf = lookup(order.symbol)
      if (inf === undefined) {
        decisionsBySymbol[order.symbol] = failClosed()
        entryPlanRejections[order.symbol] = 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS'
        continue
      }
      const filterDecision = evaluateV59XenonJevFilter({
        admission:
          'equityPolicyHash' in observation.protocol && observation.protocol.equityPolicyHash === v59EquityPolicyHash
            ? 'VETO_ONLY'
            : 'CONVICTION',
        request: inf.request,
        rawResponse: inf.rawResponse,
        symbol: order.symbol,
        tag,
        side: order.side,
      })
      decisionsBySymbol[order.symbol] = filterDecision
      if (!filterDecision.admitted) entryPlanRejections[order.symbol] = 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS'
    }

    const basket = applyV59BasketHedgePolicy({
      orders: plan.fullOriginatingOrders,
      decisionsBySymbol,
      mode: 'STRICT_HEDGE_PRESERVING',
      equityMicros,
    })
    for (const symbol of Object.keys(basket.droppedReasons)) {
      entryPlanRejections[symbol] ??= 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS'
    }

    // Fixed-point funding validation: evaluate funding and cluster caps across every un-filled/un-held leg
    // in the active basket and reapply STRICT_HEDGE_PRESERVING until every admitted leg (including any F3
    // replacement leg or rescaled F1 hedge) is verified funded at its exact final notional.
    const postFundingDecisions: Record<string, V59XenonFilterDecision> = { ...decisionsBySymbol }
    const fundedBySymbol = new Map<string, { readonly notionalMicros: bigint; readonly funded: FundedXenonEntry }>()
    let finalBasket = basket
    for (let iteration = 0; iteration <= plan.fullOriginatingOrders.length; iteration++) {
      let changed = false
      for (const order of finalBasket.admittedOrders) {
        if (filledSet.has(order.symbol) || heldDirectionBySymbol.get(order.symbol) === order.side) continue
        const prior = fundedBySymbol.get(order.symbol)
        if (prior !== undefined && prior.notionalMicros === order.notionalMicros) continue
        const ctx = contextBySymbol.get(order.symbol)
        const funded = ctx === undefined ? null : yield* fundV59Order(observation, capacity, order, ctx)
        if (funded === null) {
          changed = true
          fundedBySymbol.delete(order.symbol)
          entryPlanRejections[order.symbol] = 'NO_FUNDED_CANDIDATES'
          const prev = postFundingDecisions[order.symbol]
          if (prev !== undefined) {
            postFundingDecisions[order.symbol] = {
              ...prev,
              admitted: false,
              rejectionReason: 'THESIS_UNSUPPORTED',
              tier: null,
            }
          }
        } else {
          fundedBySymbol.set(order.symbol, { notionalMicros: order.notionalMicros, funded })
        }
      }
      if (!changed) break
      finalBasket = applyV59BasketHedgePolicy({
        orders: plan.fullOriginatingOrders,
        decisionsBySymbol: postFundingDecisions,
        mode: 'STRICT_HEDGE_PRESERVING',
        equityMicros,
      })
    }
    for (const symbol of Object.keys(finalBasket.droppedReasons)) {
      entryPlanRejections[symbol] ??= 'NO_FUNDED_CANDIDATES'
    }

    for (const order of finalBasket.admittedOrders) {
      if (filledSet.has(order.symbol) || heldSymbols.has(order.symbol)) continue
      const verified = fundedBySymbol.get(order.symbol)
      if (verified === undefined || verified.notionalMicros !== order.notionalMicros) continue
      const { funded } = verified
      return {
        entryPlanRejections,
        selected: [{ symbol: funded.symbol, weight: funded.weight, exitPlan: funded.exitPlan }],
        ...(funded.shortLiquidityGateDecision === undefined
          ? {}
          : { shortLiquidityGateDecisions: [funded.shortLiquidityGateDecision] }),
      }
    }
    return { entryPlanRejections, selected: [] }
  })
