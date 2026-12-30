import { OrderSide } from '../execution/contracts'
import type { BaynFeatureFlags } from '../feature-flags/catalog'
import { quantityScale } from '../quantity'
import {
  defaultXenonIntradayCorePolicy,
  resolveXenonEffectiveSizingLimits,
  XENON_TRIPLE_RISK_MULTIPLIER,
} from '../strategy/xenon-intraday-core/policy'
import {
  CENT_MICROS,
  notionalMicrosToUsd,
  scaleNotionalMicrosFloorToCents,
  scaleNotionalMicrosHalfToEvenToCents,
  usdToMicros,
  usdToNotionalMicros,
  type XenonPlannedEnterOrder,
} from '../strategy/xenon-intraday-core/signals'
import { Result } from 'effect'
import { isV60PaperXenonProtocol } from './xenon-rolling-flags'
import { usesReconciledXenonBaskets, usesXenonVetoes, v60EquityPolicy } from './protocol-schema'
import {
  applyV59BasketHedgePolicy,
  evaluateV59XenonJevFilter,
  type V59XenonAdmissionMode,
  type XenonOrderTag,
  type V59XenonFilterDecision,
  type V59XenonJevRequest,
} from './v59-xenon-jev-questions'
import type { entryCapacity } from './entry-capacity'
import type { evaluateXenonPlanWithFullBasket, XenonCandidateFeatureContext } from './xenon-signals'
import {
  isExactF3W1aOrder,
  planF3W1aBalancedPairShares,
  planF3W1aPartnerShares,
  type F3PairLegCandidate,
} from '../strategy/xenon-intraday-core/f3-pair-economics'
import { evaluateFundedF1Pair } from '../strategy/xenon-intraday-core/opening-pair-economics'
import {
  allocateV60P2WaterfillShares,
  computeV60P2LegAllocationWeight,
  conservativeXenonEntryEconomics,
  conservativeXenonExposurePriceMicros,
  expectedV60P2NetDollarsMicros,
  maxExecutableV60Shares,
  type V60P2WaterfillLegInput,
} from './xenon-economics'
import {
  fundXenonEntry,
  v60HeldP2ScaleCapPpb,
  type FundedXenonEntry,
  type XenonFundingObservation,
} from './xenon-orders'
import { indexedXenonPeers } from './trading-signals'
import type { XenonHistory } from './xenon-history'
import { heldCovariance, independentXenonChoices } from './xenon-concentration'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import { isTradeAnchoredEntryPolicyV2 } from './trade-anchored-entry'
import { shortLiquidityGatePolicyForProtocol, tradeAnchoredEntryPolicyForProtocol } from './v47-equity-policy'

export const resolveV59XenonAdmissionMode = (input: {
  readonly protocol: Parameters<typeof usesXenonVetoes>[0]
  readonly tag: XenonOrderTag
}): V59XenonAdmissionMode => {
  if (isV60PaperXenonProtocol(input.protocol)) {
    return input.tag.startsWith('P2_MID') ? v60EquityPolicy.admission.rolling : v60EquityPolicy.admission.opening
  }
  return usesXenonVetoes(input.protocol) ? 'VETO_ONLY' : 'CONVICTION'
}

type Capacity = NonNullable<ReturnType<typeof entryCapacity>>
type BasketLegDecision = Pick<V59XenonFilterDecision, 'admitted' | 'rejectionReason' | 'compositeQualityMicros'>

const BASKET_SCALE_DENOM = 1_000_000_000n

// At most four opening legs or three rolling legs. Try all together first,
// then every way to keep a higher priority leg before giving it up.
const fundingChoices = (ranked: readonly XenonPlannedEnterOrder[]) => {
  let choices: XenonPlannedEnterOrder[][] = [[]]
  for (const leg of ranked) choices = choices.flatMap((choice) => [[...choice, leg], choice])
  return choices.filter((choice) => choice.length > 0)
}

const absBigInt = (value: bigint): bigint => (value < 0n ? -value : value)
const minBigInt = (a: bigint, b: bigint): bigint => (a < b ? a : b)
const maxBigInt = (a: bigint, b: bigint): bigint => (a > b ? a : b)
const clampNonNegative = (value: bigint): bigint => (value > 0n ? value : 0n)

const fundedEntryPriceMicros = (funded: FundedXenonEntry): bigint => {
  const levels = funded.exitPlan.levels
  return BigInt('minimumEntryPriceMicros' in levels ? levels.minimumEntryPriceMicros : levels.maximumEntryPriceMicros)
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
  const isV60 = isV60PaperXenonProtocol(observation.protocol)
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
    ...(isV60
      ? {
          remainingOpenRiskMicros: capacity.remainingOpenRiskMicros,
          buyingPowerMicros: capacity.buyingPowerMicros,
        }
      : {}),
  })
}

export const selectFundedXenonBasket = (
  observation: XenonFundingObservation & {
    readonly xenonFilledSymbols?: readonly string[]
    readonly xenonHistory?: XenonHistory
  },
  capacity: Capacity,
  plan: Result.Result.Success<ReturnType<typeof evaluateXenonPlanWithFullBasket>>,
  lookup: (symbol: string) => { readonly request: V59XenonJevRequest; readonly rawResponse: unknown } | undefined,
  options?: {
    readonly plannedF1DirNotionalMicros?: bigint
    readonly featureFlags?: BaynFeatureFlags
  },
) =>
  Result.gen(function* () {
    const { equityMicros, heldSymbols } = capacity
    const entryPlanRejections: Record<string, 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS' | 'NO_FUNDED_CANDIDATES'> = {}
    if (
      isV60PaperXenonProtocol(observation.protocol) &&
      plan.fullOriginatingOrders.some((order) => order.action === 'EXIT' && order.tag === 'F3_W1B_DROP')
    ) {
      return { entryPlanRejections, selected: [] }
    }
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
        }),
        protocol: observation.protocol,
        request: inf.request,
        rawResponse: inf.rawResponse,
        symbol,
        tag,
        side: order.side,
      })
      decisionsBySymbol[symbol] = filterDecision
      if (!filterDecision.admitted) entryPlanRejections[symbol] = 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS'
    }

    const fullOriginatingEnters = plan.fullOriginatingOrders.filter((order) => order.action === 'ENTER')
    const isF1Plan = fullOriginatingEnters.some((order) => order.tag.startsWith('F1_'))
    const isF3W1aPlan = fullOriginatingEnters.some((order) => order.tag === 'F3_W1A_L' || order.tag === 'F3_W1A_S')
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
    const selectBasket = (candidates = orders) =>
      applyV59BasketHedgePolicy({
        orders: candidates,
        decisionsBySymbol,
        mode: 'STRICT_HEDGE_PRESERVING',
        equityMicros,
        ...(isF1Plan && plannedF1DirNotionalMicros !== undefined ? { plannedF1DirNotionalMicros } : {}),
        ...(reconciled ? { reconciledFills: filledSet } : {}),
      })
    const basket = selectBasket()
    if (!reconciled) {
      // Historical receipts recorded provisional exclusions before re-ranking unfunded legs.
      for (const symbol of Object.keys(basket.droppedReasons)) {
        entryPlanRejections[symbol] ??= 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS'
      }
    }

    const isV60 = isV60PaperXenonProtocol(observation.protocol)
    const heldPositionBySymbol = new Map<
      string,
      NonNullable<XenonFundingObservation['portfolio']>['brokerState']['positions'][number]
    >()
    if (isV60) {
      for (const position of observation.portfolio?.brokerState.positions ?? []) {
        if (BigInt(position.quantityAtoms) !== 0n) heldPositionBySymbol.set(position.symbol, position)
      }
    }
    const { heldNetMicros, maxPortfolioNetMicros, remainingGrossMicros } = capacity
    const maxSymbolMicros = capacity.maxSymbolExposureMicros ?? capacity.maxPortfolioGrossMicros
    const origF1DirMicros = isF1Plan ? (plannedF1DirNotionalMicros ?? 0n) : 0n
    const f1MinOrderNotionalMicros = usdToNotionalMicros(defaultXenonIntradayCorePolicy.minOrderNotionalUsd)
    const f3MinOrderNotionalMicros = f1MinOrderNotionalMicros
    const featureFlagOption = options?.featureFlags === undefined ? undefined : { featureFlags: options.featureFlags }

    const isHeld = (order: XenonPlannedEnterOrder) => filledSet.has(order.symbol) || heldSymbols.has(order.symbol)

    function* fundV60F3W1aBasket(admittedOrders: readonly XenonPlannedEnterOrder[]) {
      const heldBasketOrders = admittedOrders.filter(isHeld)
      const unfilledBasketOrders = admittedOrders.filter((order) => !isHeld(order))
      if (unfilledBasketOrders.length === 0) return undefined
      if (heldSymbols.size + unfilledBasketOrders.length > observation.protocol.maximumPositions) return undefined
      if (!admittedOrders.every(isExactF3W1aOrder)) return undefined
      const totalLongCount = admittedOrders.filter((order) => order.side === 'LONG').length
      const totalShortCount = admittedOrders.filter((order) => order.side === 'SHORT').length
      if (totalLongCount === 0 || totalLongCount !== totalShortCount) return undefined

      const clusterCounts = new Map(capacity.heldClusterDirectionCounts)
      for (const order of unfilledBasketOrders) {
        const cluster = portfolioRiskClusterForSymbol(order.symbol)
        if (cluster === undefined) continue
        const key = `${cluster}:${order.side}`
        const nextCount = (clusterCounts.get(key) ?? 0) + 1
        if (nextCount > capacity.portfolioRiskPolicy.maxSameDirectionPerCluster) return undefined
        clusterCounts.set(key, nextCount)
      }

      let heldLongExposureMicros = 0n
      let heldShortExposureMicros = 0n
      for (const order of heldBasketOrders) {
        const pos = heldPositionBySymbol.get(order.symbol)
        if (pos === undefined) return undefined
        const qty = BigInt(pos.quantityAtoms)
        if (qty === 0n || (order.side === 'SHORT' ? qty > 0n : qty < 0n)) return undefined
        const absMv = absBigInt(BigInt(pos.marketValueMicros))
        if (absMv <= 0n) return undefined
        if (order.side === 'SHORT') heldShortExposureMicros += absMv
        else heldLongExposureMicros += absMv
      }

      const probes: F3PairLegCandidate[] = []
      const probeBySymbol = new Map<string, F3PairLegCandidate>()
      for (const order of unfilledBasketOrders) {
        const ctx = contextBySymbol.get(order.symbol)
        const probed =
          ctx === undefined ? null : yield* fundV59Order(observation, capacity, order, ctx, featureFlagOption)
        if (probed === null) return undefined
        const entryPriceMicros = fundedEntryPriceMicros(probed)
        const shares = BigInt(probed.exitPlan.maximumQuantityAtoms) / quantityScale
        const maxExecutableShares = probed.perOrderMaxShares ?? shares
        if (entryPriceMicros <= 0n || maxExecutableShares <= 0n) return undefined
        const candidate: F3PairLegCandidate = {
          symbol: order.symbol,
          side: order.side,
          tag: order.tag as 'F3_W1A_L' | 'F3_W1A_S',
          plannedNotionalMicros: order.notionalMicros,
          entryPriceMicros,
          touchPriceMicros: probed.touchPriceMicros ?? entryPriceMicros,
          maxExecutableShares,
        }
        probes.push(candidate)
        probeBySymbol.set(order.symbol, candidate)
      }

      const evaluateF3SharePlan = (sharePlan: ReadonlyMap<string, bigint>) =>
        Result.gen(function* () {
          const entries: FundedXenonEntry[] = []
          let sumExposure = 0n
          let sumBp = 0n
          let sumOpenRisk = 0n
          let minNet = heldNetMicros
          let maxNet = heldNetMicros
          for (const order of unfilledBasketOrders) {
            const shares = sharePlan.get(order.symbol)
            const probe = probeBySymbol.get(order.symbol)
            if (shares === undefined || probe === undefined || shares <= 0n) {
              return { valid: false, fundedFirst: undefined as FundedXenonEntry | undefined }
            }
            const sizedNotionalMicros = shares * probe.entryPriceMicros
            if (
              sizedNotionalMicros < f3MinOrderNotionalMicros ||
              shares * probe.touchPriceMicros < f3MinOrderNotionalMicros ||
              sizedNotionalMicros > order.notionalMicros
            ) {
              return { valid: false, fundedFirst: undefined as FundedXenonEntry | undefined }
            }
            const sizedOrder: XenonPlannedEnterOrder = {
              ...order,
              notionalMicros: sizedNotionalMicros,
              notionalUsd: notionalMicrosToUsd(sizedNotionalMicros),
            }
            const ctx = contextBySymbol.get(order.symbol)
            const legFunded =
              ctx === undefined ? null : yield* fundV59Order(observation, capacity, sizedOrder, ctx, featureFlagOption)
            const economics = legFunded?.conservativeEconomics
            if (legFunded === null || economics === undefined) {
              return { valid: false, fundedFirst: undefined as FundedXenonEntry | undefined }
            }
            const returnedShares = BigInt(legFunded.exitPlan.maximumQuantityAtoms) / quantityScale
            if (returnedShares !== shares) {
              return { valid: false, fundedFirst: undefined as FundedXenonEntry | undefined }
            }
            const { notionalMicros, exposureNotionalMicros, requiredBuyingPowerMicros, conservativeStopLossMicros } =
              economics
            if (
              exposureNotionalMicros > maxSymbolMicros ||
              conservativeStopLossMicros > capacity.perOrderRiskBudgetMicros
            ) {
              return { valid: false, fundedFirst: undefined as FundedXenonEntry | undefined }
            }
            sumExposure += exposureNotionalMicros
            sumBp += requiredBuyingPowerMicros
            sumOpenRisk += conservativeStopLossMicros
            minNet += order.side === 'SHORT' ? -exposureNotionalMicros : notionalMicros
            maxNet += order.side === 'SHORT' ? -notionalMicros : exposureNotionalMicros
            if (minNet < -maxPortfolioNetMicros || maxNet > maxPortfolioNetMicros) {
              return { valid: false, fundedFirst: undefined as FundedXenonEntry | undefined }
            }
            entries.push(legFunded)
          }
          const valid =
            entries.length === unfilledBasketOrders.length &&
            sumExposure <= remainingGrossMicros &&
            sumBp <= capacity.buyingPowerMicros &&
            sumOpenRisk <= capacity.remainingOpenRiskMicros
          return { valid, fundedFirst: entries[0] }
        })

      function* searchF3SharePlan(
        lowStart: bigint,
        highStart: bigint,
        buildPlan: (capMicros: bigint) => ReadonlyMap<string, bigint> | null,
      ) {
        let lo = lowStart
        let hi = highStart
        let bestFunded: FundedXenonEntry | undefined
        while (lo <= hi) {
          const mid = (lo + hi) / 2n
          const planAtMid = buildPlan(mid * CENT_MICROS)
          if (planAtMid === null) {
            lo = mid + 1n
            continue
          }
          const evalAtMid = yield* evaluateF3SharePlan(planAtMid)
          if (evalAtMid.valid) {
            bestFunded = evalAtMid.fundedFirst
            lo = mid + 1n
          } else {
            hi = mid - 1n
          }
        }
        return bestFunded
      }

      const unfilledLongs = probes.filter((candidate) => candidate.side === 'LONG')
      const unfilledShorts = probes.filter((candidate) => candidate.side === 'SHORT')

      if (unfilledLongs.length === 0 || unfilledShorts.length === 0) {
        const initialPlan = planF3W1aPartnerShares({
          heldLongExposureMicros,
          heldShortExposureMicros,
          unfilledLegs: probes,
          minOrderNotionalMicros: f3MinOrderNotionalMicros,
        })
        if (initialPlan === null) return undefined
        const initialEval = yield* evaluateF3SharePlan(initialPlan)
        if (initialEval.valid) return initialEval.fundedFirst

        const unfilledSide = probes[0]!.side
        const residualMicros =
          unfilledSide === 'SHORT'
            ? heldLongExposureMicros - heldShortExposureMicros
            : heldShortExposureMicros - heldLongExposureMicros
        const totalCapMax = minBigInt(
          residualMicros,
          probes.reduce(
            (sum, leg) => sum + minBigInt(leg.plannedNotionalMicros, leg.maxExecutableShares * leg.touchPriceMicros),
            0n,
          ),
        )
        return yield* searchF3SharePlan(
          (f3MinOrderNotionalMicros * BigInt(probes.length)) / CENT_MICROS,
          totalCapMax / CENT_MICROS - 1n,
          (totalCapMicros) =>
            planF3W1aPartnerShares({
              heldLongExposureMicros,
              heldShortExposureMicros,
              unfilledLegs: probes,
              minOrderNotionalMicros: f3MinOrderNotionalMicros,
              totalCapMicros,
            }),
        )
      }

      if (unfilledLongs.length !== unfilledShorts.length) return undefined
      const initialPlan = planF3W1aBalancedPairShares({
        heldLongExposureMicros,
        heldShortExposureMicros,
        unfilledLongs,
        unfilledShorts,
        minOrderNotionalMicros: f3MinOrderNotionalMicros,
      })
      if (initialPlan === null) return undefined
      const initialEval = yield* evaluateF3SharePlan(initialPlan)
      if (initialEval.valid) return initialEval.fundedFirst

      const legCap = (leg: F3PairLegCandidate) =>
        minBigInt(leg.plannedNotionalMicros, leg.maxExecutableShares * leg.touchPriceMicros)
      let minSideTarget: bigint
      let maxSideTarget: bigint
      if (heldLongExposureMicros === 0n && heldShortExposureMicros === 0n) {
        minSideTarget = f3MinOrderNotionalMicros * BigInt(unfilledLongs.length)
        maxSideTarget = unfilledLongs.reduce(
          (sum, legL, idx) => sum + minBigInt(legCap(legL), legCap(unfilledShorts[idx]!)),
          0n,
        )
      } else {
        minSideTarget = maxBigInt(heldLongExposureMicros, heldShortExposureMicros) + f3MinOrderNotionalMicros
        maxSideTarget = minBigInt(
          heldLongExposureMicros + unfilledLongs.reduce((sum, leg) => sum + legCap(leg), 0n),
          heldShortExposureMicros + unfilledShorts.reduce((sum, leg) => sum + legCap(leg), 0n),
        )
      }
      return yield* searchF3SharePlan(
        minSideTarget / CENT_MICROS,
        maxSideTarget / CENT_MICROS - 1n,
        (sideTargetCapMicros) =>
          planF3W1aBalancedPairShares({
            heldLongExposureMicros,
            heldShortExposureMicros,
            unfilledLongs,
            unfilledShorts,
            minOrderNotionalMicros: f3MinOrderNotionalMicros,
            sideTargetCapMicros,
          }),
      )
    }

    function* fundV60P2WaterfillBasket(admittedOrders: readonly XenonPlannedEnterOrder[]) {
      const heldBasketOrders = admittedOrders.filter(isHeld)
      const unfilledBasketOrders = admittedOrders.filter((order) => !isHeld(order))
      if (unfilledBasketOrders.length === 0) return undefined
      if (heldSymbols.size + unfilledBasketOrders.length > observation.protocol.maximumPositions) return undefined
      const clusterCounts = new Map(capacity.heldClusterDirectionCounts)
      for (const order of unfilledBasketOrders) {
        const cluster = portfolioRiskClusterForSymbol(order.symbol)
        if (cluster === undefined) continue
        const key = `${cluster}:${order.side}`
        const nextCount = (clusterCounts.get(key) ?? 0) + 1
        if (nextCount > capacity.portfolioRiskPolicy.maxSameDirectionPerCluster) return undefined
        clusterCounts.set(key, nextCount)
      }

      const firstCtx = plan.featureContexts[0]
      const windowMinutes =
        firstCtx === undefined
          ? undefined
          : { originatingMinute: firstCtx.originatingMinute, signalMinute: firstCtx.signalMinute }
      const heldCapPpb = yield* v60HeldP2ScaleCapPpb({
        protocol: observation.protocol,
        feeAt: observation.snapshot.manifest.rangeEndAt,
        equityMicros,
        maxSymbolExposureMicros: maxSymbolMicros,
        perOrderRiskBudgetMicros: capacity.perOrderRiskBudgetMicros,
        positions: observation.portfolio?.brokerState.positions ?? [],
        heldOrders: heldBasketOrders,
        useExecutableRiskCap: true,
        snapshot: observation.snapshot,
        ...(observation.portfolio === undefined ? {} : { orders: observation.portfolio.brokerState.orders }),
        ...(windowMinutes === undefined ? {} : { windowMinutes }),
      })
      if (heldCapPpb <= 0n) return undefined

      const p2BasketRiskBudgetMicros = minBigInt(capacity.remainingOpenRiskMicros, capacity.remainingSessionRiskMicros)
      if (p2BasketRiskBudgetMicros <= 0n) return undefined

      let heldP2ExposureMicros = 0n
      for (const order of heldBasketOrders) {
        const pos = heldPositionBySymbol.get(order.symbol)
        if (pos !== undefined) heldP2ExposureMicros += absBigInt(BigInt(pos.marketValueMicros))
      }
      const tripleSizing = resolveXenonEffectiveSizingLimits(
        defaultXenonIntradayCorePolicy,
        XENON_TRIPLE_RISK_MULTIPLIER,
      )
      const p2BudgetFractionPct = BigInt(Math.round(tripleSizing.p2NetBudgetEquityFraction * 100))
      const remainingP2BudgetMicros = clampNonNegative(
        (equityMicros * p2BudgetFractionPct) / 100n - heldP2ExposureMicros,
      )
      const basketSide = unfilledBasketOrders[0]!.side
      const netHeadroomMicros =
        basketSide === 'SHORT'
          ? clampNonNegative(maxPortfolioNetMicros + heldNetMicros)
          : clampNonNegative(maxPortfolioNetMicros - heldNetMicros)
      const exposureBudgetMicros = minBigInt(
        remainingGrossMicros,
        minBigInt(remainingP2BudgetMicros, netHeadroomMicros),
      )
      if (exposureBudgetMicros <= 0n) return undefined

      const standaloneCap: Capacity = {
        ...capacity,
        remainingOpenRiskMicros: p2BasketRiskBudgetMicros,
      }
      const minimumBuyNotionalMicros = BigInt(observation.protocol.executionModel.precision.minimumBuyNotionalMicros)
      const rangeStartMs = Date.parse(observation.snapshot.manifest.rangeStartAt)

      const causalAlignedReturnBps = (order: XenonPlannedEnterOrder, ctx: XenonCandidateFeatureContext): bigint => {
        if (Number.isFinite(rangeStartMs)) {
          const prevMs = rangeStartMs + (ctx.originatingMinute - 30) * 60_000
          const currMs = rangeStartMs + ctx.originatingMinute * 60_000
          const prevBar = observation.snapshot.bars.findLast(
            (bar) => bar.symbol === order.symbol && bar.final && Date.parse(bar.eventAt) === prevMs,
          )
          const currBar = observation.snapshot.bars.findLast(
            (bar) => bar.symbol === order.symbol && bar.final && Date.parse(bar.eventAt) === currMs,
          )
          if (
            prevBar !== undefined &&
            currBar !== undefined &&
            Number.isFinite(prevBar.close) &&
            prevBar.close > 0 &&
            Number.isFinite(currBar.close) &&
            currBar.close > 0
          ) {
            const rawBps = ((currBar.close - prevBar.close) / prevBar.close) * 10_000
            const aligned = order.side === 'SHORT' ? -rawBps : rawBps
            const floored = BigInt(Math.floor(aligned))
            return floored > 10n ? floored : 10n
          }
        }
        const fallback = BigInt(Math.round(Math.abs(ctx.rawSignalValue)))
        return fallback > 10n ? fallback : 10n
      }

      const probeOrderFor = (order: XenonPlannedEnterOrder, ctx: XenonCandidateFeatureContext, capPpb: bigint) => {
        let probeNotionalMicros: bigint
        if (capPpb === BASKET_SCALE_DENOM) {
          const policyCapUsd =
            (order.tag === 'P2_MID_ETF' ? tripleSizing.etfCapUsd : tripleSizing.p2EquityCapUsd) * ctx.volScale
          const policyCapMicros = usdToNotionalMicros(policyCapUsd)
          probeNotionalMicros = minBigInt(maxSymbolMicros, maxBigInt(order.notionalMicros, policyCapMicros))
        } else {
          probeNotionalMicros = scaleNotionalMicrosFloorToCents(order.notionalMicros, capPpb, BASKET_SCALE_DENOM)
        }
        if (probeNotionalMicros <= 0n) return undefined
        return probeNotionalMicros === order.notionalMicros
          ? order
          : { ...order, notionalMicros: probeNotionalMicros, notionalUsd: notionalMicrosToUsd(probeNotionalMicros) }
      }

      const quoteSpreadBpsFor = (symbol: string): bigint => {
        const quote = observation.snapshot.latestQuotes[symbol]
        const bidMicros =
          quote !== undefined && Number.isFinite(quote.bidPrice) && quote.bidPrice > 0
            ? usdToMicros(quote.bidPrice)
            : 0n
        const askMicros =
          quote !== undefined && Number.isFinite(quote.askPrice) && quote.askPrice > 0
            ? usdToMicros(quote.askPrice)
            : 0n
        const midMicros = (bidMicros + askMicros) / 2n
        return midMicros > 0n && askMicros >= bidMicros ? ((askMicros - bidMicros) * 10_000n) / midMicros : 0n
      }

      const roundTripFeeBpsFor = (econ: NonNullable<FundedXenonEntry['conservativeEconomics']>): bigint => {
        const exitFeeApproxMicros =
          econ.side === 'SHORT'
            ? econ.entryFeeMicros
            : econ.stopExit.proceedsMicros - econ.stopExit.conservativeNetMicros
        return econ.notionalMicros > 0n
          ? ((econ.entryFeeMicros + maxBigInt(0n, exitFeeApproxMicros)) * 10_000n) / econ.notionalMicros
          : 0n
      }

      // If heldCapPpb < 1 only because a previously water-filled leg was capped by the joint
      // risk/exposure/BP budget (not a broker partial fill), exempt it so remaining legs are
      // not double-shrunk below their share of the remaining joint budgets.
      let effectiveHeldCapPpb = heldCapPpb
      if (effectiveHeldCapPpb < BASKET_SCALE_DENOM && heldBasketOrders.length > 0) {
        const brokerOrders = observation.portfolio?.brokerState.orders ?? []
        const hasBrokerPartial = heldBasketOrders.some((order) => {
          const expectedEntrySide = order.side === 'SHORT' ? OrderSide.Sell : OrderSide.Buy
          return brokerOrders.some(
            (o) =>
              o.parentBrokerOrderId === undefined &&
              o.symbol === order.symbol &&
              o.side === expectedEntrySide &&
              BigInt(o.filledQuantityAtoms) > 0n &&
              (o.quantityAtoms === undefined || BigInt(o.filledQuantityAtoms) < BigInt(o.quantityAtoms)),
          )
        })
        if (!hasBrokerPartial) {
          const preLegs: V60P2WaterfillLegInput[] = []
          const heldChecks: { readonly symbol: string; readonly heldWholeShares: bigint }[] = []
          let heldRiskSum = 0n
          let heldBpSum = 0n
          let heldExpSum = 0n
          let canVerifyHeld = true
          const feeAt = observation.snapshot.manifest.rangeEndAt
          const maxSymbolWeightBps = BigInt(Math.round(observation.protocol.maximumSymbolWeight * 10_000))

          for (const order of heldBasketOrders) {
            const pos = heldPositionBySymbol.get(order.symbol)
            if (pos === undefined) {
              canVerifyHeld = false
              break
            }
            const absQtyAtoms = absBigInt(BigInt(pos.quantityAtoms))
            const heldWholeShares = absQtyAtoms / quantityScale
            const avgEntryMicros = BigInt(pos.averageEntryPriceMicros)
            if (heldWholeShares <= 0n || avgEntryMicros <= 0n) {
              canVerifyHeld = false
              break
            }
            const heldEntryPriceMicros =
              order.side === 'SHORT'
                ? minBigInt(avgEntryMicros, order.bracketMicros.entryLimitPriceMicros)
                : maxBigInt(avgEntryMicros, order.bracketMicros.entryLimitPriceMicros)
            const heldExposurePriceMicros = maxBigInt(avgEntryMicros, order.bracketMicros.entryLimitPriceMicros)
            const nominalWholeShares = heldEntryPriceMicros > 0n ? order.notionalMicros / heldEntryPriceMicros : 0n
            const maxSymbolWeightShares =
              equityMicros > 0n && heldEntryPriceMicros > 0n
                ? (equityMicros * maxSymbolWeightBps) / (10_000n * heldEntryPriceMicros)
                : 0n
            const heldUpperShares = minBigInt(nominalWholeShares, maxSymbolWeightShares)
            const execFit = yield* maxExecutableV60Shares({
              protocol: observation.protocol,
              symbol: order.symbol,
              side: order.side,
              feeAt,
              entryPriceMicros: heldEntryPriceMicros,
              exposurePriceMicros: heldExposurePriceMicros,
              stopLimitPriceMicros: order.bracketMicros.stopLimitPriceMicros,
              upperShares: heldUpperShares,
              maxSymbolExposureMicros: maxSymbolMicros,
              riskBudgetMicros: capacity.perOrderRiskBudgetMicros,
              minimumBuyNotionalMicros,
            })
            if (execFit.shares <= 0n || execFit.econ === undefined) {
              canVerifyHeld = false
              break
            }
            const heldEcon = yield* conservativeXenonEntryEconomics({
              protocol: observation.protocol,
              symbol: order.symbol,
              side: order.side,
              feeAt,
              entryPriceMicros: heldEntryPriceMicros,
              exposurePriceMicros: heldExposurePriceMicros,
              stopLimitPriceMicros: order.bracketMicros.stopLimitPriceMicros,
              shares: heldWholeShares,
            })
            heldRiskSum += heldEcon.conservativeStopLossMicros
            heldBpSum += heldEcon.requiredBuyingPowerMicros
            heldExpSum += heldEcon.exposureNotionalMicros
            const heldCtx = contextBySymbol.get(order.symbol)
            const weight = computeV60P2LegAllocationWeight({
              alignedReturnBps:
                heldCtx !== undefined
                  ? causalAlignedReturnBps(order, heldCtx)
                  : windowMinutes !== undefined && Number.isFinite(rangeStartMs)
                    ? (() => {
                        const prevMs = rangeStartMs + (windowMinutes.originatingMinute - 30) * 60_000
                        const currMs = rangeStartMs + windowMinutes.originatingMinute * 60_000
                        const prevBar = observation.snapshot.bars.findLast(
                          (b) => b.symbol === order.symbol && b.final && Date.parse(b.eventAt) === prevMs,
                        )
                        const currBar = observation.snapshot.bars.findLast(
                          (b) => b.symbol === order.symbol && b.final && Date.parse(b.eventAt) === currMs,
                        )
                        if (
                          prevBar !== undefined &&
                          currBar !== undefined &&
                          Number.isFinite(prevBar.close) &&
                          prevBar.close > 0 &&
                          Number.isFinite(currBar.close) &&
                          currBar.close > 0
                        ) {
                          const rawBps = ((currBar.close - prevBar.close) / prevBar.close) * 10_000
                          const floored = BigInt(Math.floor(order.side === 'SHORT' ? -rawBps : rawBps))
                          return floored > 10n ? floored : 10n
                        }
                        return 10n
                      })()
                    : 10n,
              spreadBps: quoteSpreadBpsFor(order.symbol),
              roundTripFeeBps: roundTripFeeBpsFor(execFit.econ),
              stopDistanceBps: BigInt(order.bracketMicros.stopDistanceBps),
              compositeQualityMicros: decisionsBySymbol[order.symbol]?.compositeQualityMicros ?? 750_000n,
            })
            preLegs.push({
              symbol: order.symbol,
              entryPriceMicros: heldEntryPriceMicros,
              exposurePriceMicros: heldExposurePriceMicros,
              stopLimitPriceMicros: order.bracketMicros.stopLimitPriceMicros,
              maxShares: execFit.shares,
              standaloneEcon: execFit.econ,
              maxSymbolExposureMicros: maxSymbolMicros,
              perOrderRiskBudgetMicros: capacity.perOrderRiskBudgetMicros,
              minimumBuyNotionalMicros,
              weightMicros: weight.weightMicros,
            })
            heldChecks.push({ symbol: order.symbol, heldWholeShares })
          }

          if (canVerifyHeld) {
            const preRiskBudget = minBigInt(capacity.sessionRiskBudgetMicros, p2BasketRiskBudgetMicros + heldRiskSum)
            const preBpBudget = capacity.buyingPowerMicros + heldBpSum
            const preExpBudget = minBigInt(
              remainingGrossMicros + heldExpSum,
              (equityMicros * p2BudgetFractionPct) / 100n,
            )
            const preCap: Capacity = {
              ...capacity,
              remainingOpenRiskMicros: preRiskBudget,
              buyingPowerMicros: preBpBudget,
              remainingGrossMicros: remainingGrossMicros + heldExpSum,
            }
            for (const order of unfilledBasketOrders) {
              const ctx = contextBySymbol.get(order.symbol)
              const probeOrder = ctx === undefined ? undefined : probeOrderFor(order, ctx, BASKET_SCALE_DENOM)
              if (ctx === undefined || probeOrder === undefined) {
                canVerifyHeld = false
                break
              }
              const probed = yield* fundV59Order(observation, preCap, probeOrder, ctx, featureFlagOption)
              if (probed === null || probed.conservativeEconomics === undefined) {
                canVerifyHeld = false
                break
              }
              const entryPriceMicros = fundedEntryPriceMicros(probed)
              const econ = probed.conservativeEconomics
              const maxShares = BigInt(econ.quantityAtoms) / quantityScale
              if (entryPriceMicros <= 0n || maxShares <= 0n) {
                canVerifyHeld = false
                break
              }
              const q = observation.snapshot.latestQuotes[order.symbol]
              const exposurePriceMicros = conservativeXenonExposurePriceMicros({
                side: order.side,
                entryPriceMicros,
                bidMicros:
                  q !== undefined && Number.isFinite(q.bidPrice) && q.bidPrice > 0
                    ? usdToMicros(q.bidPrice)
                    : entryPriceMicros,
                askMicros:
                  q !== undefined && Number.isFinite(q.askPrice) && q.askPrice > 0
                    ? usdToMicros(q.askPrice)
                    : entryPriceMicros,
                recoveredWideQuote: probed.tradeAnchoredEntryDecision?.recoveredFromWideIexSpread === true,
              })
              const weight = computeV60P2LegAllocationWeight({
                alignedReturnBps: causalAlignedReturnBps(order, ctx),
                spreadBps: quoteSpreadBpsFor(order.symbol),
                roundTripFeeBps: roundTripFeeBpsFor(econ),
                stopDistanceBps: BigInt(order.bracketMicros.stopDistanceBps),
                compositeQualityMicros: decisionsBySymbol[order.symbol]?.compositeQualityMicros ?? 750_000n,
              })
              preLegs.push({
                symbol: order.symbol,
                entryPriceMicros,
                exposurePriceMicros,
                stopLimitPriceMicros: order.bracketMicros.stopLimitPriceMicros,
                maxShares,
                standaloneEcon: econ,
                maxSymbolExposureMicros: maxSymbolMicros,
                perOrderRiskBudgetMicros: capacity.perOrderRiskBudgetMicros,
                minimumBuyNotionalMicros,
                weightMicros: weight.weightMicros,
              })
            }
            if (canVerifyHeld) {
              const preAllocated = yield* allocateV60P2WaterfillShares({
                protocol: observation.protocol,
                feeAt,
                side: basketSide,
                legs: preLegs,
                riskBudgetMicros: preRiskBudget,
                buyingPowerMicros: preBpBudget,
                exposureBudgetMicros: preExpBudget,
              })
              if (
                preAllocated !== null &&
                heldChecks.every((hc) => {
                  const target = preAllocated.get(hc.symbol)
                  return target !== undefined && hc.heldWholeShares >= target.shares - 1n
                })
              ) {
                effectiveHeldCapPpb = BASKET_SCALE_DENOM
              }
            }
          }
        }
      }

      const waterfillLegs: V60P2WaterfillLegInput[] = []
      const legMeta: {
        readonly order: XenonPlannedEnterOrder
        readonly ctx: XenonCandidateFeatureContext
        readonly probeOrder: XenonPlannedEnterOrder
        readonly netEdgeBps: bigint
        readonly qualityFactorMicros: bigint
        readonly compositeQualityMicros: bigint
        readonly rankIdx: number
      }[] = []

      for (let rankIdx = 0; rankIdx < unfilledBasketOrders.length; rankIdx++) {
        const order = unfilledBasketOrders[rankIdx]!
        const ctx = contextBySymbol.get(order.symbol)
        if (ctx === undefined) return undefined
        const probeOrder = probeOrderFor(order, ctx, effectiveHeldCapPpb)
        if (probeOrder === undefined) return undefined
        const probed = yield* fundV59Order(observation, standaloneCap, probeOrder, ctx, featureFlagOption)
        if (probed === null || probed.conservativeEconomics === undefined) return undefined
        const entryPriceMicros = fundedEntryPriceMicros(probed)
        const econ = probed.conservativeEconomics
        const maxShares = BigInt(econ.quantityAtoms) / quantityScale
        if (entryPriceMicros <= 0n || maxShares <= 0n) return undefined
        const exposurePriceMicros = conservativeXenonExposurePriceMicros({
          side: order.side,
          entryPriceMicros,
          bidMicros: (() => {
            const q = observation.snapshot.latestQuotes[order.symbol]
            return q !== undefined && Number.isFinite(q.bidPrice) && q.bidPrice > 0
              ? usdToMicros(q.bidPrice)
              : entryPriceMicros
          })(),
          askMicros: (() => {
            const q = observation.snapshot.latestQuotes[order.symbol]
            return q !== undefined && Number.isFinite(q.askPrice) && q.askPrice > 0
              ? usdToMicros(q.askPrice)
              : entryPriceMicros
          })(),
          recoveredWideQuote: probed.tradeAnchoredEntryDecision?.recoveredFromWideIexSpread === true,
        })
        const compositeQualityMicros = decisionsBySymbol[order.symbol]?.compositeQualityMicros ?? 500_000n
        const weight = computeV60P2LegAllocationWeight({
          alignedReturnBps: causalAlignedReturnBps(order, ctx),
          spreadBps: quoteSpreadBpsFor(order.symbol),
          roundTripFeeBps: roundTripFeeBpsFor(econ),
          stopDistanceBps: BigInt(order.bracketMicros.stopDistanceBps),
          compositeQualityMicros,
        })
        waterfillLegs.push({
          symbol: order.symbol,
          entryPriceMicros,
          exposurePriceMicros,
          stopLimitPriceMicros: order.bracketMicros.stopLimitPriceMicros,
          maxShares,
          standaloneEcon: econ,
          maxSymbolExposureMicros: maxSymbolMicros,
          perOrderRiskBudgetMicros: capacity.perOrderRiskBudgetMicros,
          minimumBuyNotionalMicros,
          weightMicros: weight.weightMicros,
        })
        legMeta.push({
          order,
          ctx,
          probeOrder,
          netEdgeBps: weight.netEdgeBps,
          qualityFactorMicros: weight.qualityFactorMicros,
          compositeQualityMicros,
          rankIdx,
        })
      }

      const allocated = yield* allocateV60P2WaterfillShares({
        protocol: observation.protocol,
        feeAt: observation.snapshot.manifest.rangeEndAt,
        side: basketSide,
        legs: waterfillLegs,
        riskBudgetMicros: p2BasketRiskBudgetMicros,
        buyingPowerMicros: capacity.buyingPowerMicros,
        exposureBudgetMicros,
      })
      if (allocated === null) return undefined

      // Re-verify every leg through fundV59Order at its exact allocated whole-share notional.
      const verified: {
        readonly funded: FundedXenonEntry
        readonly expectedNetDollarsMicros: bigint
        readonly compositeQualityMicros: bigint
        readonly rankIdx: number
      }[] = []
      let sumExposure = 0n
      let sumBp = 0n
      let sumOpenRisk = 0n
      let minNet = heldNetMicros
      let maxNet = heldNetMicros

      for (let i = 0; i < legMeta.length; i++) {
        const meta = legMeta[i]!
        const legAlloc = allocated.get(meta.order.symbol)
        const wfInput = waterfillLegs[i]!
        if (legAlloc === undefined || legAlloc.shares <= 0n) return undefined
        const sizedNotionalMicros = legAlloc.shares * wfInput.entryPriceMicros
        const sizedOrder: XenonPlannedEnterOrder =
          sizedNotionalMicros === meta.order.notionalMicros
            ? meta.order
            : {
                ...meta.order,
                notionalMicros: sizedNotionalMicros,
                notionalUsd: notionalMicrosToUsd(sizedNotionalMicros),
              }
        const legFunded = yield* fundV59Order(observation, standaloneCap, sizedOrder, meta.ctx, featureFlagOption)
        const economics = legFunded?.conservativeEconomics
        if (legFunded === null || economics === undefined) return undefined
        const returnedShares = BigInt(legFunded.exitPlan.maximumQuantityAtoms) / quantityScale
        if (returnedShares !== legAlloc.shares) return undefined
        const { notionalMicros, exposureNotionalMicros, requiredBuyingPowerMicros, conservativeStopLossMicros } =
          economics
        if (
          exposureNotionalMicros > maxSymbolMicros ||
          conservativeStopLossMicros > capacity.perOrderRiskBudgetMicros
        ) {
          return undefined
        }
        sumExposure += exposureNotionalMicros
        sumBp += requiredBuyingPowerMicros
        sumOpenRisk += conservativeStopLossMicros
        minNet += meta.order.side === 'SHORT' ? -exposureNotionalMicros : notionalMicros
        maxNet += meta.order.side === 'SHORT' ? -notionalMicros : exposureNotionalMicros
        if (minNet < -maxPortfolioNetMicros || maxNet > maxPortfolioNetMicros) return undefined
        verified.push({
          funded: legFunded,
          expectedNetDollarsMicros: expectedV60P2NetDollarsMicros({
            allocatedNotionalMicros: notionalMicros,
            netEdgeBps: meta.netEdgeBps,
            qualityFactorMicros: meta.qualityFactorMicros,
          }),
          compositeQualityMicros: meta.compositeQualityMicros,
          rankIdx: meta.rankIdx,
        })
      }
      if (
        verified.length !== unfilledBasketOrders.length ||
        sumExposure > remainingGrossMicros ||
        sumBp > capacity.buyingPowerMicros ||
        sumOpenRisk > p2BasketRiskBudgetMicros
      ) {
        return undefined
      }

      // Preserve Jev quality priority; break equal-quality ties by highest expected net dollars after costs.
      verified.sort((a, b) => {
        if (b.compositeQualityMicros !== a.compositeQualityMicros) {
          return b.compositeQualityMicros > a.compositeQualityMicros ? 1 : -1
        }
        if (b.expectedNetDollarsMicros !== a.expectedNetDollarsMicros) {
          return b.expectedNetDollarsMicros > a.expectedNetDollarsMicros ? 1 : -1
        }
        return a.rankIdx - b.rankIdx
      })
      return verified[0]?.funded
    }

    function* fundV60Basket(admittedOrders: readonly XenonPlannedEnterOrder[]) {
      if (isF3W1aPlan) {
        return yield* fundV60F3W1aBasket(admittedOrders)
      }
      const isP2Plan = admittedOrders.every((order) => order.tag.startsWith('P2_MID'))
      if (isP2Plan && capacity.isTripleRisk && options?.featureFlags?.xenonObservedRanking === true) {
        return yield* fundV60P2WaterfillBasket(admittedOrders)
      }
      const heldBasketOrders = admittedOrders.filter(isHeld)
      const unfilledBasketOrders = admittedOrders.filter((order) => !isHeld(order))
      if (unfilledBasketOrders.length === 0) return undefined
      if (heldSymbols.size + unfilledBasketOrders.length > observation.protocol.maximumPositions) return undefined
      const clusterCounts = new Map(capacity.heldClusterDirectionCounts)
      for (const order of unfilledBasketOrders) {
        const cluster = portfolioRiskClusterForSymbol(order.symbol)
        if (cluster === undefined) continue
        const key = `${cluster}:${order.side}`
        const nextCount = (clusterCounts.get(key) ?? 0) + 1
        if (nextCount > capacity.portfolioRiskPolicy.maxSameDirectionPerCluster) return undefined
        clusterCounts.set(key, nextCount)
      }

      // Derive held-fill scale ceiling so subsequent legs match already-filled notional ratios
      // instead of re-enlarging when equity or buying power changes between fills.
      let heldCapPpb = BASKET_SCALE_DENOM
      let heldHedgeExposureMicros = 0n
      let heldDirExposureMicros = 0n
      const f1HedgeOrder = isF1Plan ? admittedOrders.find((order) => order.tag === 'F1_MEGA_HEDGE') : undefined
      const f1DirOrders = isF1Plan ? admittedOrders.filter((order) => order.tag !== 'F1_MEGA_HEDGE') : []
      const unfilledDirOrders = isF1Plan ? unfilledBasketOrders.filter((order) => order.tag !== 'F1_MEGA_HEDGE') : []
      const openingHedge = isF1Plan && unfilledBasketOrders.some((order) => order.tag === 'F1_MEGA_HEDGE')
      const admDirMicros = isF1Plan ? f1DirOrders.reduce((sum, order) => sum + order.notionalMicros, 0n) : 0n
      if (isF1Plan) {
        const heldHedgeOrder = heldBasketOrders.find((order) => order.tag === 'F1_MEGA_HEDGE')
        const heldDirOrders = heldBasketOrders.filter((order) => order.tag !== 'F1_MEGA_HEDGE')
        let heldHedgeFillNotionalMicros = 0n
        let heldDirFillNotionalMicros = 0n
        let heldDirPlannedMicros = 0n
        let heldDirAnyUnderfilled = false
        for (const order of heldDirOrders) {
          const pos = heldPositionBySymbol.get(order.symbol)
          if (pos === undefined) continue
          const absQtyAtoms = absBigInt(BigInt(pos.quantityAtoms))
          if (absQtyAtoms === 0n) continue
          const avgEntryMicros = BigInt(pos.averageEntryPriceMicros)
          const fillNotionalMicros = (absQtyAtoms * avgEntryMicros) / quantityScale
          heldDirFillNotionalMicros += fillNotionalMicros
          heldDirExposureMicros += absBigInt(BigInt(pos.marketValueMicros))
          heldDirPlannedMicros += order.notionalMicros
          const heldWholeShares = absQtyAtoms / quantityScale
          const unitPriceMicros = maxBigInt(avgEntryMicros, order.bracketMicros.entryLimitPriceMicros)
          if (
            order.notionalMicros > 0n &&
            fillNotionalMicros < order.notionalMicros &&
            (heldWholeShares + 1n) * unitPriceMicros <= order.notionalMicros
          ) {
            heldDirAnyUnderfilled = true
          }
        }
        if (heldHedgeOrder !== undefined) {
          const pos = heldPositionBySymbol.get(heldHedgeOrder.symbol)
          if (pos !== undefined && heldHedgeOrder.notionalMicros > 0n) {
            const absQtyAtoms = absBigInt(BigInt(pos.quantityAtoms))
            if (absQtyAtoms > 0n) {
              const avgEntryMicros = BigInt(pos.averageEntryPriceMicros)
              heldHedgeFillNotionalMicros = (absQtyAtoms * avgEntryMicros) / quantityScale
              heldHedgeExposureMicros = absBigInt(BigInt(pos.marketValueMicros))
              const expectedTargetMicros =
                origF1DirMicros > 0n && admDirMicros < origF1DirMicros
                  ? minBigInt(
                      heldHedgeOrder.notionalMicros,
                      scaleNotionalMicrosHalfToEvenToCents(
                        heldHedgeOrder.notionalMicros,
                        admDirMicros,
                        origF1DirMicros,
                      ),
                    )
                  : heldHedgeOrder.notionalMicros
              const heldWholeShares = absQtyAtoms / quantityScale
              const unitPriceMicros = maxBigInt(avgEntryMicros, heldHedgeOrder.bracketMicros.entryLimitPriceMicros)
              const effectiveHeldHedgeMicros = minBigInt(
                expectedTargetMicros,
                maxBigInt(heldHedgeFillNotionalMicros, heldHedgeExposureMicros),
              )
              const effectiveHeldDirMicros = minBigInt(heldDirFillNotionalMicros, heldDirExposureMicros)
              if (
                expectedTargetMicros > 0n &&
                heldHedgeFillNotionalMicros < expectedTargetMicros &&
                (heldWholeShares + 1n) * unitPriceMicros <= expectedTargetMicros
              ) {
                const targetTotalDirMicros = (effectiveHeldHedgeMicros * admDirMicros) / expectedTargetMicros
                const unfilledDirPlannedMicros = unfilledDirOrders.reduce(
                  (sum, order) => sum + order.notionalMicros,
                  0n,
                )
                const neededDirMicros = clampNonNegative(targetTotalDirMicros - effectiveHeldDirMicros)
                if (unfilledDirPlannedMicros > 0n) {
                  heldCapPpb = minBigInt(heldCapPpb, (neededDirMicros * BASKET_SCALE_DENOM) / unfilledDirPlannedMicros)
                }
              }
            }
          }
        } else if (heldDirOrders.length > 0 && heldDirPlannedMicros > 0n) {
          const effectiveHeldDirMicros = minBigInt(heldDirFillNotionalMicros, heldDirExposureMicros)
          if (
            (heldDirAnyUnderfilled && heldDirFillNotionalMicros < heldDirPlannedMicros) ||
            (heldDirExposureMicros < heldDirFillNotionalMicros && effectiveHeldDirMicros < heldDirPlannedMicros)
          ) {
            heldCapPpb = minBigInt(heldCapPpb, (effectiveHeldDirMicros * BASKET_SCALE_DENOM) / heldDirPlannedMicros)
          }
        }
      } else {
        heldCapPpb = minBigInt(
          heldCapPpb,
          yield* v60HeldP2ScaleCapPpb({
            protocol: observation.protocol,
            feeAt: observation.snapshot.manifest.rangeEndAt,
            equityMicros,
            maxSymbolExposureMicros: maxSymbolMicros,
            perOrderRiskBudgetMicros: capacity.perOrderRiskBudgetMicros,
            positions: observation.portfolio?.brokerState.positions ?? [],
            heldOrders: heldBasketOrders,
            useExecutableRiskCap: isP2Plan,
            snapshot: observation.snapshot,
            ...(observation.portfolio === undefined ? {} : { orders: observation.portfolio.brokerState.orders }),
          }),
        )
      }

      // Probe proportional funding before testing a larger order against size-sensitive liquidity gates.
      // Raw dollar targets are not a ceiling: per-order risk caps and whole shares can make a larger scale fit.
      let rawGross = 0n
      let rawBp = 0n
      let rawNet = 0n
      let rawMaxLeg = 0n
      for (const order of unfilledBasketOrders) {
        rawGross += order.notionalMicros
        rawBp += order.side === 'SHORT' ? (order.notionalMicros * 3n + 1n) / 2n : order.notionalMicros
        rawNet += order.side === 'SHORT' ? -order.notionalMicros : order.notionalMicros
        if (order.notionalMicros > rawMaxLeg) rawMaxLeg = order.notionalMicros
      }
      let probePpb = heldCapPpb
      if (rawGross > 0n) {
        probePpb = minBigInt(probePpb, (remainingGrossMicros * BASKET_SCALE_DENOM) / rawGross)
      }
      if (rawBp > 0n) {
        probePpb = minBigInt(probePpb, (clampNonNegative(capacity.buyingPowerMicros) * BASKET_SCALE_DENOM) / rawBp)
      }
      if (rawNet > 0n) {
        probePpb = minBigInt(
          probePpb,
          (clampNonNegative(maxPortfolioNetMicros - heldNetMicros) * BASKET_SCALE_DENOM) / rawNet,
        )
      } else if (rawNet < 0n) {
        probePpb = minBigInt(
          probePpb,
          (clampNonNegative(maxPortfolioNetMicros + heldNetMicros) * BASKET_SCALE_DENOM) / -rawNet,
        )
      } else if (absBigInt(heldNetMicros) > maxPortfolioNetMicros) {
        probePpb = 0n
      }
      if (rawMaxLeg > 0n) {
        probePpb = minBigInt(probePpb, (maxSymbolMicros * BASKET_SCALE_DENOM) / rawMaxLeg)
      }
      if (probePpb <= 0n) return undefined

      const evaluateScaledBasket = (scalePpb: bigint) =>
        Result.gen(function* () {
          const entries: {
            readonly order: XenonPlannedEnterOrder
            readonly funded: FundedXenonEntry
            readonly entryPriceMicros: bigint
          }[] = []
          let sumExposure = 0n
          let sumBp = 0n
          let sumOpenRisk = 0n
          let fundedHedgeNotionalMicros = 0n
          let fundedDirNotionalMicros = 0n
          let fundedHedgeExposureMicros = 0n
          let fundedDirExposureMicros = 0n
          let minNet = heldNetMicros
          let maxNet = heldNetMicros
          let fitsPrefixNet = true
          let fitsPerSymbol = true
          let anyDisproportionatelyClipped = false

          for (const order of unfilledBasketOrders) {
            const scaledNotionalMicros =
              scalePpb === BASKET_SCALE_DENOM
                ? order.notionalMicros
                : scaleNotionalMicrosFloorToCents(order.notionalMicros, scalePpb, BASKET_SCALE_DENOM)
            if (scaledNotionalMicros <= 0n) continue
            const scaledOrder: XenonPlannedEnterOrder =
              scaledNotionalMicros === order.notionalMicros
                ? order
                : {
                    ...order,
                    notionalMicros: scaledNotionalMicros,
                    notionalUsd: notionalMicrosToUsd(scaledNotionalMicros),
                  }
            const ctx = contextBySymbol.get(order.symbol)
            const funded =
              ctx === undefined ? null : yield* fundV59Order(observation, capacity, scaledOrder, ctx, featureFlagOption)
            if (funded === null) continue
            const entryPriceMicros = fundedEntryPriceMicros(funded)
            const shares = BigInt(funded.exitPlan.maximumQuantityAtoms) / quantityScale
            const economics = funded.conservativeEconomics
            if (economics === undefined || funded.perOrderMaxShares === undefined) continue
            if (unfilledBasketOrders.length > 1 && shares < funded.perOrderMaxShares) {
              anyDisproportionatelyClipped = true
            }
            const { notionalMicros, exposureNotionalMicros, requiredBuyingPowerMicros, conservativeStopLossMicros } =
              economics
            if (
              exposureNotionalMicros > maxSymbolMicros ||
              conservativeStopLossMicros > capacity.perOrderRiskBudgetMicros
            ) {
              fitsPerSymbol = false
            }
            if (isF1Plan) {
              const touchNotionalMicros =
                funded.touchPriceMicros !== undefined ? shares * funded.touchPriceMicros : notionalMicros
              if (order.tag === 'F1_MEGA_HEDGE') {
                fundedHedgeNotionalMicros += notionalMicros
                fundedHedgeExposureMicros += maxBigInt(notionalMicros, exposureNotionalMicros)
              } else {
                fundedDirNotionalMicros += notionalMicros
                fundedDirExposureMicros += minBigInt(notionalMicros, touchNotionalMicros)
              }
            }
            sumExposure += exposureNotionalMicros
            sumBp += requiredBuyingPowerMicros
            sumOpenRisk += conservativeStopLossMicros
            // Mixed legs can fill at different ends of their respective price ranges.
            minNet += order.side === 'SHORT' ? -exposureNotionalMicros : notionalMicros
            maxNet += order.side === 'SHORT' ? -notionalMicros : exposureNotionalMicros
            if (minNet < -maxPortfolioNetMicros || maxNet > maxPortfolioNetMicros) {
              fitsPrefixNet = false
            }
            entries.push({ order, funded, entryPriceMicros })
          }

          const complete = entries.length === unfilledBasketOrders.length
          const fitsF1UnfilledHedge =
            !openingHedge ||
            unfilledDirOrders.length > 0 ||
            (fundedHedgeNotionalMicros < heldDirExposureMicros && fundedHedgeExposureMicros < heldDirExposureMicros)
          const fitsAggregate =
            complete &&
            !anyDisproportionatelyClipped &&
            fitsPerSymbol &&
            fitsPrefixNet &&
            fitsF1UnfilledHedge &&
            sumExposure <= remainingGrossMicros &&
            sumBp <= capacity.buyingPowerMicros &&
            sumOpenRisk <= capacity.remainingOpenRiskMicros

          return {
            complete,
            entries,
            fitsAggregate,
            fundedHedgeNotionalMicros,
            fundedDirNotionalMicros,
            fundedHedgeExposureMicros,
            fundedDirExposureMicros,
          }
        })

      const f1DirSide = f1DirOrders[0]?.side
      const f1PairAdmitted = (candidate: {
        readonly fundedHedgeNotionalMicros: bigint
        readonly fundedDirNotionalMicros: bigint
        readonly fundedHedgeExposureMicros: bigint
        readonly fundedDirExposureMicros: bigint
      }) =>
        !isF1Plan ||
        (f1HedgeOrder !== undefined &&
          f1DirSide !== undefined &&
          f1DirOrders.every((order) => order.side === f1DirSide) &&
          evaluateFundedF1Pair({
            hedgeSide: f1HedgeOrder.side,
            dirSide: f1DirSide,
            hedgeNotionalMicros: heldHedgeExposureMicros + candidate.fundedHedgeNotionalMicros,
            dirNotionalMicros: heldDirExposureMicros + candidate.fundedDirNotionalMicros,
            hedgeExposureNotionalMicros: heldHedgeExposureMicros + candidate.fundedHedgeExposureMicros,
            dirExposureNotionalMicros: heldDirExposureMicros + candidate.fundedDirExposureMicros,
            ...(isHeld(f1HedgeOrder)
              ? {}
              : {
                  unfilledHedgeNotionalMicros: candidate.fundedHedgeNotionalMicros,
                  minOrderNotionalMicros: f1MinOrderNotionalMicros,
                }),
          }).admitted)

      const minimumBuyNotionalMicros = BigInt(observation.protocol.executionModel.precision.minimumBuyNotionalMicros)
      const minOneSharePpbFor = (
        entries: readonly { readonly order: XenonPlannedEnterOrder; readonly entryPriceMicros: bigint }[],
      ): bigint => {
        let minPpb = 1n
        for (const { order, entryPriceMicros } of entries) {
          if (order.notionalMicros <= 0n || entryPriceMicros <= 0n) continue
          const minFloor =
            order.side === 'SHORT' ? entryPriceMicros : maxBigInt(entryPriceMicros, minimumBuyNotionalMicros)
          const neededNotional = ((minFloor + CENT_MICROS - 1n) / CENT_MICROS) * CENT_MICROS
          const legMinPpb = (neededNotional * BASKET_SCALE_DENOM + order.notionalMicros - 1n) / order.notionalMicros
          if (legMinPpb > minPpb) minPpb = legMinPpb
        }
        return minPpb
      }

      // The first F1 order is the hedge. Unused directional dollars must not increase its
      // post-veto share of the portfolio. Later orders are bounded by the actual hedge fill.
      const maxScalePpb = openingHedge ? probePpb : heldCapPpb
      const probe = yield* evaluateScaledBasket(probePpb)
      let low: bigint
      let high: bigint
      let bestEval: typeof probe
      if (probe.fitsAggregate) {
        if (probePpb >= maxScalePpb) {
          return f1PairAdmitted(probe) ? probe.entries[0]?.funded : undefined
        }
        const full = yield* evaluateScaledBasket(maxScalePpb)
        if (full.fitsAggregate) {
          return f1PairAdmitted(full) ? full.entries[0]?.funded : undefined
        }
        low = probePpb
        high = maxScalePpb - 1n
        bestEval = probe
      } else {
        const boundEval = probe.complete || probePpb >= maxScalePpb ? probe : yield* evaluateScaledBasket(maxScalePpb)
        if (!boundEval.complete) return undefined
        if (boundEval.fitsAggregate) {
          return f1PairAdmitted(boundEval) ? boundEval.entries[0]?.funded : undefined
        }
        low = minOneSharePpbFor(boundEval.entries)
        high = (boundEval === probe ? probePpb : maxScalePpb) - 1n
        if (low > high) return undefined
        bestEval = yield* evaluateScaledBasket(low)
        if (!bestEval.fitsAggregate) return undefined
      }
      while (low < high) {
        const mid = (low + high + 1n) / 2n
        const candidate = yield* evaluateScaledBasket(mid)
        if (candidate.fitsAggregate) {
          low = mid
          bestEval = candidate
        } else {
          high = mid - 1n
        }
      }
      return f1PairAdmitted(bestEval) ? bestEval.entries[0]?.funded : undefined
    }

    let funded: FundedXenonEntry | undefined
    if (isV60) {
      const enters = orders.filter((order) => order.action === 'ENTER')
      const held = enters.filter(isHeld)
      const pending = enters.filter((order) => !isHeld(order) && decisionsBySymbol[order.symbol]?.admitted)
      if (isF3W1aPlan && !fullOriginatingEnters.every(isExactF3W1aOrder)) {
        for (const leg of pending) entryPlanRejections[leg.symbol] = 'NO_FUNDED_CANDIDATES'
        return { entryPlanRejections, selected: [] }
      }
      const rolling = pending.every((order) => order.tag.startsWith('P2_MID'))
      const observedQuality =
        rolling && options?.featureFlags?.xenonObservedRanking === true
          ? (order: XenonPlannedEnterOrder) => decisionsBySymbol[order.symbol]!.compositeQualityMicros
          : undefined
      const rank = new Map(basket.admittedOrders.map((order, index) => [order.symbol, index]))
      const marginal =
        observedQuality === undefined
          ? undefined
          : heldCovariance(
              observation.xenonHistory,
              observation.snapshot.manifest.sessionDate,
              heldPositionBySymbol,
              pending,
            )
      const ranked = pending.toSorted((a, b) => {
        if (observedQuality === undefined) return (rank.get(a.symbol) ?? rank.size) - (rank.get(b.symbol) ?? rank.size)
        const difference = observedQuality(b) - observedQuality(a)
        if (difference !== 0n || marginal === undefined) return Number(difference)
        return Number(marginal.get(a.symbol)! - marginal.get(b.symbol)!)
      })
      const choices = fundingChoices(ranked)
      const window = plan.featureContexts[0]
      const directional = rolling || pending.every((order) => order.tag === 'F3_W1B_ETF')
      const allowed =
        pending.length > 0 && directional && window !== undefined
          ? independentXenonChoices({
              choices,
              held: heldDirectionBySymbol,
              policy: capacity.portfolioRiskPolicy,
              peers: indexedXenonPeers(observation.snapshot, window),
              originatingMinute: window.originatingMinute,
              observedQuality,
            })
          : choices
      const f3ObservedContext =
        isF3W1aPlan && reconciled && options?.featureFlags?.xenonObservedRanking === true
          ? plan.featureContexts.find((ctx) => ctx.order.tag === 'F3_W1A_L' || ctx.order.tag === 'F3_W1A_S')
          : undefined
      const maxF3PendingLegs =
        f3ObservedContext !== undefined && f3ObservedContext.originatingMinute === 1
          ? Math.min(2, Math.max(0, 3 - (f3ObservedContext.signalMinute - f3ObservedContext.originatingMinute)))
          : undefined
      let fundedLegs: readonly XenonPlannedEnterOrder[] = []
      for (const choice of allowed) {
        if (maxF3PendingLegs !== undefined && choice.length > maxF3PendingLegs) continue
        // Always start from unscaled orders. Recheck the pair and rescale the
        // hedge against the original plan; a prior fill cannot be dropped.
        const candidates = [...held, ...choice]
        const { admittedOrders } = selectBasket(candidates)
        if (admittedOrders.length !== candidates.length) continue
        funded = yield* fundV60Basket(admittedOrders)
        if (funded === undefined) continue
        fundedLegs = choice
        break
      }
      for (const leg of pending) {
        if (!fundedLegs.includes(leg)) entryPlanRejections[leg.symbol] = 'NO_FUNDED_CANDIDATES'
      }
    } else {
      const fundedBySymbol = new Map<string, { readonly notionalMicros: bigint; readonly funded: FundedXenonEntry }>()
      let finalBasket = basket
      for (let iteration = 0; iteration <= orders.length; iteration++) {
        let changed = false
        for (const order of finalBasket.admittedOrders) {
          if (isHeld(order)) continue
          const prior = fundedBySymbol.get(order.symbol)
          if (prior !== undefined && prior.notionalMicros === order.notionalMicros) continue
          const ctx = contextBySymbol.get(order.symbol)
          const entry =
            ctx === undefined ? null : yield* fundV59Order(observation, capacity, order, ctx, featureFlagOption)
          if (entry === null) {
            changed = true
            fundedBySymbol.delete(order.symbol)
            entryPlanRejections[order.symbol] = 'NO_FUNDED_CANDIDATES'
            delete decisionsBySymbol[order.symbol]
          } else {
            fundedBySymbol.set(order.symbol, { notionalMicros: order.notionalMicros, funded: entry })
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
        if (isHeld(order)) continue
        const verified = fundedBySymbol.get(order.symbol)
        if (verified?.notionalMicros !== order.notionalMicros) continue
        funded = verified.funded
        break
      }
    }

    if (funded !== undefined) {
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
