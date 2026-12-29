import { Result } from 'effect'
import type { BaynFeatureFlags } from '../feature-flags/catalog'
import { defaultXenonIntradayCorePolicy } from '../strategy/xenon-intraday-core/policy'
import type { XenonPlannedEnterOrder } from '../strategy/xenon-intraday-core/signals'
import { resolveXenonRiskScaleSelection, usesReconciledXenonBaskets, usesXenonVetoes } from './protocol-schema'
import {
  applyV59BasketHedgePolicy,
  evaluateV59XenonJevFilter,
  type V59P2ConcentrationPolicy,
  type V59XenonFilterDecision,
  type V59XenonJevRequest,
} from './v59-xenon-jev-questions'
import type { entryCapacity } from './entry-capacity'
import type { evaluateXenonPlanWithFullBasket, XenonCandidateFeatureContext } from './xenon-signals'
import { fundXenonEntry, type FundedXenonEntry, type XenonFundingObservation } from './xenon-orders'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import { isTradeAnchoredEntryPolicyV2 } from './trade-anchored-entry'
import {
  protectiveStopLimitSlippageBps,
  shortLiquidityGatePolicyForProtocol,
  tradeAnchoredEntryPolicyForProtocol,
} from './v47-equity-policy'

type Capacity = NonNullable<ReturnType<typeof entryCapacity>>
type BasketLegDecision = Pick<V59XenonFilterDecision, 'admitted' | 'rejectionReason' | 'compositeQualityMicros'>

export interface XenonBasketProportionalClipResult {
  readonly orders: readonly XenonPlannedEnterOrder[]
  readonly scaleNumerator: bigint
  readonly scaleDenominator: bigint
  readonly clipped: boolean
  readonly bindingConstraint: 'NONE' | 'BUYING_POWER' | 'GROSS' | 'NET' | 'OPEN_RISK'
}

const CENT_MICROS = 10_000n

/**
 * Deterministically scales all unfilled admitted legs in the active basket quota by the tightest
 * exact rational capacity ratio (buying power incl. 150% Reg-T short collateral, gross, net, or
 * aggregate open stop-limit risk) before per-leg funding, preserving relative basket weights and
 * avoiding clipping by dropping the last leg.
 */
export const clipXenonBasketProportionally = (input: {
  readonly orders: readonly XenonPlannedEnterOrder[]
  readonly filledSet: ReadonlySet<string>
  readonly heldDirectionBySymbol: ReadonlyMap<string, 'LONG' | 'SHORT'>
  readonly capacity: Capacity
  readonly protocol: XenonFundingObservation['protocol']
}): XenonBasketProportionalClipResult => {
  const { orders, filledSet, heldDirectionBySymbol, capacity, protocol } = input
  const remainingSlots = Math.max(0, protocol.maximumPositions - capacity.heldSymbols.size)
  if (remainingSlots === 0 || capacity.equityMicros <= 0n) {
    return {
      orders,
      scaleNumerator: 1n,
      scaleDenominator: 1n,
      clipped: false,
      bindingConstraint: 'NONE',
    }
  }
  const cohortIndices: number[] = []
  for (let i = 0; i < orders.length && cohortIndices.length < remainingSlots; i++) {
    const order = orders[i]!
    if (filledSet.has(order.symbol) || heldDirectionBySymbol.get(order.symbol) === order.side) continue
    cohortIndices.push(i)
  }
  if (cohortIndices.length === 0) {
    return {
      orders,
      scaleNumerator: 1n,
      scaleDenominator: 1n,
      clipped: false,
      bindingConstraint: 'NONE',
    }
  }

  const maxSymbolWeightBps = BigInt(Math.round(protocol.maximumSymbolWeight * 10_000))
  const maxSymbolNotionalMicros = (capacity.equityMicros * maxSymbolWeightBps) / 10_000n
  const collarBps = BigInt(protectiveStopLimitSlippageBps(protocol))

  const cohortSet = new Set(cohortIndices)
  const clampedByIndex = new Map<number, bigint>()
  let totalGrossMicros = 0n
  let totalBpMicros = 0n
  let totalNetDeltaMicros = 0n
  let totalOpenRiskMicros = 0n

  for (const idx of cohortIndices) {
    const order = orders[idx]!
    const clamped = order.notionalMicros > maxSymbolNotionalMicros ? maxSymbolNotionalMicros : order.notionalMicros
    clampedByIndex.set(idx, clamped)
    totalGrossMicros += clamped
    totalBpMicros += order.side === 'SHORT' ? (clamped * 3n + 1n) / 2n : clamped
    totalNetDeltaMicros += order.side === 'LONG' ? clamped : -clamped
    totalOpenRiskMicros += (clamped * (BigInt(order.bracketMicros.stopDistanceBps) + collarBps) + 9_999n) / 10_000n
  }

  let bestNum = 1n
  let bestDen = 1n
  let bindingConstraint: XenonBasketProportionalClipResult['bindingConstraint'] = 'NONE'
  const considerConstraint = (
    name: Exclude<XenonBasketProportionalClipResult['bindingConstraint'], 'NONE'>,
    headroomRaw: bigint,
    demand: bigint,
  ) => {
    if (demand <= 0n) return
    const headroom = headroomRaw > 0n ? headroomRaw : 0n
    if (headroom * bestDen < bestNum * demand) {
      bestNum = headroom
      bestDen = demand
      bindingConstraint = name
    }
  }

  considerConstraint('BUYING_POWER', capacity.buyingPowerMicros, totalBpMicros)
  considerConstraint('GROSS', capacity.remainingGrossMicros, totalGrossMicros)
  if (totalNetDeltaMicros > 0n) {
    considerConstraint('NET', capacity.maxPortfolioNetMicros - capacity.heldNetMicros, totalNetDeltaMicros)
  } else if (totalNetDeltaMicros < 0n) {
    considerConstraint('NET', capacity.maxPortfolioNetMicros + capacity.heldNetMicros, -totalNetDeltaMicros)
  }
  considerConstraint('OPEN_RISK', capacity.remainingOpenRiskMicros, totalOpenRiskMicros)

  if (bindingConstraint === 'NONE') {
    return {
      orders,
      scaleNumerator: 1n,
      scaleDenominator: 1n,
      clipped: false,
      bindingConstraint: 'NONE',
    }
  }

  const clippedOrders = orders.map((order, idx) => {
    if (!cohortSet.has(idx)) return order
    const clamped = clampedByIndex.get(idx)!
    const scaledRaw = (clamped * bestNum) / bestDen
    const scaledFloored = (scaledRaw / CENT_MICROS) * CENT_MICROS
    const finalMicros = scaledFloored > clamped ? clamped : scaledFloored
    return {
      ...order,
      notionalMicros: finalMicros,
      notionalUsd: Number(finalMicros) / 1_000_000,
    }
  })

  return {
    orders: clippedOrders,
    scaleNumerator: bestNum,
    scaleDenominator: bestDen,
    clipped: true,
    bindingConstraint,
  }
}

export const fundV59Order = (
  observation: XenonFundingObservation,
  capacity: Capacity,
  order: XenonCandidateFeatureContext['order'],
  ctx?: XenonCandidateFeatureContext,
  options?: { readonly featureFlags?: BaynFeatureFlags },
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
    ...(options?.featureFlags === undefined ? {} : { featureFlags: options.featureFlags }),
  })
}

export const selectFundedXenonBasket = (
  observation: XenonFundingObservation & { readonly xenonFilledSymbols?: readonly string[] },
  capacity: Capacity,
  plan: Result.Result.Success<ReturnType<typeof evaluateXenonPlanWithFullBasket>>,
  lookup: (symbol: string) => { readonly request: V59XenonJevRequest; readonly rawResponse: unknown } | undefined,
  options?: {
    readonly p2ConcentrationPolicy?: V59P2ConcentrationPolicy
    readonly plannedF1DirNotionalMicros?: bigint
    readonly featureFlags?: BaynFeatureFlags
  },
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
    const reconciled = usesReconciledXenonBaskets(observation.protocol)
    const admission = usesXenonVetoes(observation.protocol) ? 'VETO_ONLY' : 'CONVICTION'
    const decisionsBySymbol: Record<string, BasketLegDecision> = {}
    // A leg excluded by the planner before inference has no Jev verdict to reject.
    const orders = reconciled
      ? plan.fullOriginatingOrders.filter(({ symbol }) => filledSet.has(symbol) || contextBySymbol.has(symbol))
      : plan.fullOriginatingOrders

    for (const order of orders) {
      if (order.action !== 'ENTER') continue
      const { symbol, tag } = order
      const held = heldDirectionBySymbol.get(symbol)
      if (reconciled) {
        // A broker position can only complete this basket with a matching fill from this window.
        if (held !== undefined || filledSet.has(symbol)) {
          if (held !== order.side || !filledSet.has(symbol)) return { entryPlanRejections, selected: [] }
          continue
        }
      } else if (held !== undefined && held !== order.side) {
        // Opposite-side open position cannot be entered and must not occupy a basket slot.
        entryPlanRejections[symbol] = 'NO_FUNDED_CANDIDATES'
        continue
      } else if (filledSet.has(symbol) || held === order.side) {
        // Retained protocols ranked held legs as perfect scores.
        decisionsBySymbol[symbol] = { admitted: true, rejectionReason: null, compositeQualityMicros: 1_000_000n }
        continue
      }
      const inf = lookup(symbol)
      if (inf === undefined) {
        entryPlanRejections[symbol] = 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS'
        continue
      }
      const filterDecision = evaluateV59XenonJevFilter({
        admission,
        request: inf.request,
        rawResponse: inf.rawResponse,
        symbol,
        tag,
        side: order.side,
      })
      decisionsBySymbol[symbol] = filterDecision
      if (!filterDecision.admitted) entryPlanRejections[symbol] = 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS'
    }

    const p2ConcentrationPolicy = options?.p2ConcentrationPolicy
    const hasP2Mid = orders.some((order) => order.action === 'ENTER' && order.tag.startsWith('P2_'))
    const p2OccupiedFills =
      !reconciled && p2ConcentrationPolicy === 'SINGLE_LEG_PER_WINDOW' && hasP2Mid
        ? new Set(
            orders
              .filter(
                (order) =>
                  order.action === 'ENTER' &&
                  order.tag.startsWith('P2_') &&
                  (filledSet.has(order.symbol) || heldDirectionBySymbol.get(order.symbol) === order.side),
              )
              .map((order) => order.symbol),
          )
        : undefined
    const fullOriginatingEnters = plan.fullOriginatingOrders.filter((order) => order.action === 'ENTER')
    const isF1Plan = fullOriginatingEnters.some((order) => order.tag.startsWith('F1_'))
    const filteredF1DirNotionalMicros = isF1Plan
      ? fullOriginatingEnters
          .filter((order) => order.tag !== 'F1_MEGA_HEDGE')
          .reduce((sum, order) => sum + order.notionalMicros, 0n)
      : undefined
    const suppliedF1DirNotionalMicros = options?.plannedF1DirNotionalMicros
    const plannedF1DirNotionalMicros =
      filteredF1DirNotionalMicros !== undefined
        ? suppliedF1DirNotionalMicros !== undefined && suppliedF1DirNotionalMicros > filteredF1DirNotionalMicros
          ? suppliedF1DirNotionalMicros
          : filteredF1DirNotionalMicros
        : undefined
    const selectBasket = () =>
      applyV59BasketHedgePolicy({
        orders,
        decisionsBySymbol,
        mode: 'STRICT_HEDGE_PRESERVING',
        equityMicros,
        ...(isF1Plan && plannedF1DirNotionalMicros !== undefined ? { plannedF1DirNotionalMicros } : {}),
        ...(p2ConcentrationPolicy === undefined ? {} : { p2ConcentrationPolicy }),
        ...(reconciled
          ? { reconciledFills: filledSet }
          : p2OccupiedFills !== undefined && p2OccupiedFills.size > 0
            ? { reconciledFills: p2OccupiedFills }
            : {}),
      })
    const basket = selectBasket()
    if (!reconciled) {
      // Historical receipts recorded provisional exclusions before re-ranking unfunded legs.
      for (const symbol of Object.keys(basket.droppedReasons)) {
        entryPlanRejections[symbol] ??= 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS'
      }
    }

    // Fixed-point funding validation: evaluate funding and cluster caps across every un-filled/un-held leg
    // in the active basket and reapply STRICT_HEDGE_PRESERVING until every admitted leg (including any F3
    // replacement leg or rescaled F1 hedge) is verified funded at its exact final notional.
    const proportionalBasketClipEnabled =
      resolveXenonRiskScaleSelection(observation.protocol, options?.featureFlags?.xenonTripleRisk).targetScaleFactor > 1
    const minOrderNotionalMicros = BigInt(defaultXenonIntradayCorePolicy.minOrderNotionalUsd) * 1_000_000n
    const fundedBySymbol = new Map<string, { readonly notionalMicros: bigint; readonly funded: FundedXenonEntry }>()
    let finalBasket = basket
    let finalClippedAdmitted: readonly XenonPlannedEnterOrder[] = finalBasket.admittedOrders
    for (let iteration = 0; iteration <= orders.length; iteration++) {
      finalClippedAdmitted = proportionalBasketClipEnabled
        ? clipXenonBasketProportionally({
            orders: finalBasket.admittedOrders,
            filledSet,
            heldDirectionBySymbol,
            capacity,
            protocol: observation.protocol,
          }).orders
        : finalBasket.admittedOrders
      const remainingSlots = Math.max(0, observation.protocol.maximumPositions - capacity.heldSymbols.size)
      let unfilledEvaluated = 0
      let changed = false
      for (const order of finalClippedAdmitted) {
        if (filledSet.has(order.symbol) || heldDirectionBySymbol.get(order.symbol) === order.side) continue
        if (proportionalBasketClipEnabled && unfilledEvaluated >= remainingSlots) continue
        unfilledEvaluated += 1
        const prior = fundedBySymbol.get(order.symbol)
        if (prior !== undefined && prior.notionalMicros === order.notionalMicros) continue
        const ctx = contextBySymbol.get(order.symbol)
        const funded =
          ctx === undefined || (proportionalBasketClipEnabled && order.notionalMicros < minOrderNotionalMicros)
            ? null
            : yield* fundV59Order(
                observation,
                capacity,
                order,
                ctx,
                options?.featureFlags === undefined ? undefined : { featureFlags: options.featureFlags },
              )
        if (funded === null) {
          changed = true
          fundedBySymbol.delete(order.symbol)
          entryPlanRejections[order.symbol] = 'NO_FUNDED_CANDIDATES'
          delete decisionsBySymbol[order.symbol]
        } else {
          fundedBySymbol.set(order.symbol, { notionalMicros: order.notionalMicros, funded })
        }
      }
      if (!changed) break
      finalBasket = selectBasket()
    }
    for (const symbol of Object.keys(finalBasket.droppedReasons)) {
      if (reconciled && !contextBySymbol.has(symbol)) continue
      entryPlanRejections[symbol] ??= Object.hasOwn(basket.droppedReasons, symbol)
        ? 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS'
        : 'NO_FUNDED_CANDIDATES'
    }

    for (const order of finalClippedAdmitted) {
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
