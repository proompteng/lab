import type { BaynFeatureFlags } from '../feature-flags/catalog'
import { Result } from 'effect'
import { isPaperRollingXenonProtocol } from './xenon-rolling-flags'
import { usesReconciledXenonBaskets, usesXenonVetoes } from './protocol-schema'
import {
  applyV59BasketHedgePolicy,
  evaluateV59XenonJevFilter,
  type V59XenonAdmissionMode,
  type XenonOrderTag,
  type V59P2ConcentrationPolicy,
  type V59XenonFilterDecision,
  type V59XenonJevRequest,
} from './v59-xenon-jev-questions'
import type { entryCapacity } from './entry-capacity'
import type { evaluateXenonPlanWithFullBasket, XenonCandidateFeatureContext } from './xenon-signals'
import {
  fundXenonEntry,
  resolveXenonTradeAnchoredEntryPolicy,
  type FundedXenonEntry,
  type XenonFundingObservation,
} from './xenon-orders'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import { isTradeAnchoredEntryPolicyV2 } from './trade-anchored-entry'
import { shortLiquidityGatePolicyForProtocol, tradeAnchoredEntryPolicyForProtocol } from './v47-equity-policy'

export const resolveV59XenonAdmissionMode = (input: {
  readonly protocol: Parameters<typeof usesXenonVetoes>[0]
  readonly tag: XenonOrderTag
  readonly featureFlags?: { readonly xenonRollingConvictionMode: boolean } | undefined
}): V59XenonAdmissionMode => {
  if (
    input.featureFlags?.xenonRollingConvictionMode === true &&
    input.tag.startsWith('P2_MID') &&
    isPaperRollingXenonProtocol(input.protocol)
  )
    return 'CONVICTION'
  return usesXenonVetoes(input.protocol) ? 'VETO_ONLY' : 'CONVICTION'
}

type Capacity = NonNullable<ReturnType<typeof entryCapacity>>
type BasketLegDecision = Pick<V59XenonFilterDecision, 'admitted' | 'rejectionReason' | 'compositeQualityMicros'>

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
  const baseTradeAnchoredPolicy = tradeAnchoredEntryPolicyForProtocol(observation.protocol)
  const tradeAnchoredPolicy = isTradeAnchoredEntryPolicyV2(baseTradeAnchoredPolicy)
    ? resolveXenonTradeAnchoredEntryPolicy(baseTradeAnchoredPolicy, observation.protocol, options?.featureFlags)
    : baseTradeAnchoredPolicy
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
    const paperRollingFlags = isPaperRollingXenonProtocol(observation.protocol) ? options?.featureFlags : undefined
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
        admission: resolveV59XenonAdmissionMode({
          protocol: observation.protocol,
          tag,
          featureFlags: options?.featureFlags,
        }),
        request: inf.request,
        rawResponse: inf.rawResponse,
        symbol,
        tag,
        side: order.side,
      })
      decisionsBySymbol[symbol] = filterDecision
      if (!filterDecision.admitted) entryPlanRejections[symbol] = 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS'
    }

    const p2ConcentrationPolicy =
      options?.p2ConcentrationPolicy ??
      (paperRollingFlags?.xenonP2SingleLegPerWindow === true ? 'SINGLE_LEG_PER_WINDOW' : undefined)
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
    const fundedBySymbol = new Map<string, { readonly notionalMicros: bigint; readonly funded: FundedXenonEntry }>()
    let finalBasket = basket
    for (let iteration = 0; iteration <= orders.length; iteration++) {
      let changed = false
      for (const order of finalBasket.admittedOrders) {
        if (filledSet.has(order.symbol) || heldDirectionBySymbol.get(order.symbol) === order.side) continue
        const prior = fundedBySymbol.get(order.symbol)
        if (prior !== undefined && prior.notionalMicros === order.notionalMicros) continue
        const ctx = contextBySymbol.get(order.symbol)
        const funded =
          ctx === undefined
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
