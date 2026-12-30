import { xenonPaperEntryLimits } from './xenon-capital'
import type { BaynFeatureFlags } from '../feature-flags/catalog'
import { quantityScale } from '../quantity'
import { priceNumberToMicros } from '../strategy/execution-model/fixed-point'
import { defaultXenonIntradayCorePolicy, XENON_TRIPLE_RISK_MULTIPLIER } from '../strategy/xenon-intraday-core/policy'
import {
  CENT_MICROS,
  notionalMicrosToUsd,
  scaleNotionalMicrosFloorToCents,
  scaleNotionalMicrosHalfToEvenToCents,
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
import {
  effectiveXenonRiskMultiplier,
  type evaluateXenonPlanWithFullBasket,
  type XenonCandidateFeatureContext,
} from './xenon-signals'
import {
  isExactF3W1aOrder,
  planF3W1aBalancedPairShares,
  planF3W1aPartnerShares,
  type F3PairLegCandidate,
} from '../strategy/xenon-intraday-core/f3-pair-economics'
import { evaluateFundedF1Pair } from '../strategy/xenon-intraday-core/opening-pair-economics'
import { fundXenonEntry, type FundedXenonEntry, type XenonFundingObservation } from './xenon-orders'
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

const quoteExposureReferenceMicros = (
  observation: XenonFundingObservation,
  order: XenonPlannedEnterOrder,
  fallbackMicros: bigint,
): bigint => {
  const quote = observation.snapshot.latestQuotes[order.symbol]
  if (quote === undefined) return fallbackMicros
  const parsed =
    order.side === 'SHORT'
      ? priceNumberToMicros(quote.bidPrice, 'bid', 'DOWN')
      : priceNumberToMicros(quote.askPrice, 'ask', 'UP')
  return Result.isSuccess(parsed) && parsed.success > 0n ? parsed.success : fallbackMicros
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
  observation: XenonFundingObservation & { readonly xenonFilledSymbols?: readonly string[] },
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
    const isV60TripleRisk =
      effectiveXenonRiskMultiplier(observation.protocol, options?.featureFlags) === XENON_TRIPLE_RISK_MULTIPLIER
    const heldPositionBySymbol = new Map<
      string,
      NonNullable<XenonFundingObservation['portfolio']>['brokerState']['positions'][number]
    >()
    let heldGrossMicros = 0n
    let heldNetMicros = 0n
    if (isV60) {
      for (const position of observation.portfolio?.brokerState.positions ?? []) {
        const qty = BigInt(position.quantityAtoms)
        if (qty === 0n) continue
        heldPositionBySymbol.set(position.symbol, position)
        const absMv = absBigInt(BigInt(position.marketValueMicros))
        heldGrossMicros += absMv
        heldNetMicros += qty < 0n ? -absMv : absMv
      }
    }
    const {
      maxGrossExposureMicros: effectiveMaxGrossMicros,
      maxNetExposureMicros: effectiveMaxNetMicros,
      maxSymbolExposureMicros: effectiveMaxPerSymbolMicros,
    } = xenonPaperEntryLimits(equityMicros, isV60TripleRisk)
    const effectiveRemainingGrossMicros = clampNonNegative(effectiveMaxGrossMicros - heldGrossMicros)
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
        const rawTouch = quoteExposureReferenceMicros(observation, order, entryPriceMicros)
        const touchPriceMicros =
          probed.tradeAnchoredEntryDecision?.recoveredFromWideIexSpread === true
            ? entryPriceMicros
            : order.side === 'SHORT'
              ? maxBigInt(entryPriceMicros, rawTouch)
              : minBigInt(entryPriceMicros, rawTouch)
        const candidate: F3PairLegCandidate = {
          symbol: order.symbol,
          side: order.side,
          tag: order.tag as 'F3_W1A_L' | 'F3_W1A_S',
          plannedNotionalMicros: order.notionalMicros,
          entryPriceMicros,
          touchPriceMicros,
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
          let prefixNetAtEntry = heldNetMicros
          let prefixNetAtExposure = heldNetMicros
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
            if (legFunded === null) {
              return { valid: false, fundedFirst: undefined as FundedXenonEntry | undefined }
            }
            const returnedShares = BigInt(legFunded.exitPlan.maximumQuantityAtoms) / quantityScale
            if (returnedShares !== shares) {
              return { valid: false, fundedFirst: undefined as FundedXenonEntry | undefined }
            }
            const entryPriceMicros = fundedEntryPriceMicros(legFunded)
            const quoteRefMicros = quoteExposureReferenceMicros(observation, order, entryPriceMicros)
            const exposurePriceMicros =
              legFunded.tradeAnchoredEntryDecision?.recoveredFromWideIexSpread === true
                ? entryPriceMicros
                : maxBigInt(entryPriceMicros, quoteRefMicros)
            const legEntryNotionalMicros = shares * entryPriceMicros
            const legExposureMicros = shares * exposurePriceMicros
            if (legExposureMicros > effectiveMaxPerSymbolMicros) {
              return { valid: false, fundedFirst: undefined as FundedXenonEntry | undefined }
            }
            let legBpMicros: bigint
            let legOpenRiskMicros: bigint
            if ('collateralMicros' in legFunded.exitPlan) {
              const sellFeesMicros = clampNonNegative(
                legEntryNotionalMicros - BigInt(legFunded.exitPlan.saleNetProceedsMicros),
              )
              legBpMicros =
                maxBigInt(BigInt(legFunded.exitPlan.collateralMicros), (legExposureMicros * 3n + 1n) / 2n) +
                sellFeesMicros
              legOpenRiskMicros = clampNonNegative(-BigInt(legFunded.exitPlan.estimatedStopPnlMicros))
            } else {
              const buyFeesMicros = clampNonNegative(
                BigInt(legFunded.exitPlan.acquisitionCostMicros) - legEntryNotionalMicros,
              )
              legBpMicros = maxBigInt(
                BigInt(legFunded.exitPlan.acquisitionCostMicros),
                legExposureMicros + buyFeesMicros,
              )
              legOpenRiskMicros = clampNonNegative(
                BigInt(legFunded.exitPlan.acquisitionCostMicros) - BigInt(legFunded.exitPlan.estimatedStopNetMicros),
              )
            }
            if (
              capacity.perOrderRiskBudgetMicros !== undefined &&
              legOpenRiskMicros > capacity.perOrderRiskBudgetMicros
            ) {
              return { valid: false, fundedFirst: undefined as FundedXenonEntry | undefined }
            }
            sumExposure += legExposureMicros
            sumBp += legBpMicros
            sumOpenRisk += legOpenRiskMicros
            prefixNetAtEntry += order.side === 'SHORT' ? -legEntryNotionalMicros : legEntryNotionalMicros
            prefixNetAtExposure += order.side === 'SHORT' ? -legExposureMicros : legExposureMicros
            if (
              absBigInt(prefixNetAtEntry) > effectiveMaxNetMicros ||
              absBigInt(prefixNetAtExposure) > effectiveMaxNetMicros
            ) {
              return { valid: false, fundedFirst: undefined as FundedXenonEntry | undefined }
            }
            entries.push(legFunded)
          }
          const valid =
            entries.length === unfilledBasketOrders.length &&
            heldGrossMicros + sumExposure <= effectiveMaxGrossMicros &&
            sumBp <= capacity.buyingPowerMicros &&
            sumOpenRisk <= capacity.remainingOpenRiskMicros
          return { valid, fundedFirst: entries[0] }
        })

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
        let lo = (f3MinOrderNotionalMicros * BigInt(probes.length)) / CENT_MICROS
        let hi = totalCapMax / CENT_MICROS - 1n
        let bestFunded: FundedXenonEntry | undefined
        while (lo <= hi) {
          const mid = (lo + hi + 1n) / 2n
          const planAtMid = planF3W1aPartnerShares({
            heldLongExposureMicros,
            heldShortExposureMicros,
            unfilledLegs: probes,
            minOrderNotionalMicros: f3MinOrderNotionalMicros,
            totalCapMicros: mid * CENT_MICROS,
          })
          if (planAtMid === null) {
            lo = mid + 1n
            continue
          }
          const evalAtMid = yield* evaluateF3SharePlan(planAtMid)
          if (evalAtMid.valid) {
            bestFunded = evalAtMid.fundedFirst
            if (mid === lo) break
            lo = mid
          } else {
            hi = mid - 1n
          }
        }
        return bestFunded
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
      let lo = minSideTarget / CENT_MICROS
      let hi = maxSideTarget / CENT_MICROS - 1n
      let bestFunded: FundedXenonEntry | undefined
      while (lo <= hi) {
        const mid = (lo + hi + 1n) / 2n
        const planAtMid = planF3W1aBalancedPairShares({
          heldLongExposureMicros,
          heldShortExposureMicros,
          unfilledLongs,
          unfilledShorts,
          minOrderNotionalMicros: f3MinOrderNotionalMicros,
          sideTargetCapMicros: mid * CENT_MICROS,
        })
        if (planAtMid === null) {
          lo = mid + 1n
          continue
        }
        const evalAtMid = yield* evaluateF3SharePlan(planAtMid)
        if (evalAtMid.valid) {
          bestFunded = evalAtMid.fundedFirst
          if (mid === lo) break
          lo = mid
        } else {
          hi = mid - 1n
        }
      }
      return bestFunded
    }

    function* fundV60Basket(admittedOrders: readonly XenonPlannedEnterOrder[]) {
      if (isF3W1aPlan) {
        return yield* fundV60F3W1aBasket(admittedOrders)
      }
      const heldBasketOrders = admittedOrders.filter(isHeld)
      const unfilledBasketOrders = admittedOrders.filter((order) => !isHeld(order))

      // Derive held-fill scale ceiling so subsequent legs match already-filled notional ratios
      // instead of re-enlarging when equity or buying power changes between fills.
      let heldCapPpb = BASKET_SCALE_DENOM
      let heldHedgeExposureMicros = 0n
      let heldDirExposureMicros = 0n
      const f1HedgeOrder = isF1Plan ? admittedOrders.find((order) => order.tag === 'F1_MEGA_HEDGE') : undefined
      const f1DirOrders = isF1Plan ? admittedOrders.filter((order) => order.tag !== 'F1_MEGA_HEDGE') : []
      const admDirMicros = isF1Plan ? f1DirOrders.reduce((sum, order) => sum + order.notionalMicros, 0n) : 0n
      if (isF1Plan) {
        const heldHedgeOrder = heldBasketOrders.find((order) => order.tag === 'F1_MEGA_HEDGE')
        const heldDirOrders = heldBasketOrders.filter((order) => order.tag !== 'F1_MEGA_HEDGE')
        const unfilledDirOrders = unfilledBasketOrders.filter((order) => order.tag !== 'F1_MEGA_HEDGE')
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
              if (
                expectedTargetMicros > 0n &&
                heldHedgeFillNotionalMicros < expectedTargetMicros &&
                (heldWholeShares + 1n) * unitPriceMicros <= expectedTargetMicros
              ) {
                const targetTotalDirMicros = (heldHedgeFillNotionalMicros * admDirMicros) / expectedTargetMicros
                const unfilledDirPlannedMicros = unfilledDirOrders.reduce(
                  (sum, order) => sum + order.notionalMicros,
                  0n,
                )
                const neededDirMicros = clampNonNegative(targetTotalDirMicros - heldDirFillNotionalMicros)
                if (unfilledDirPlannedMicros > 0n) {
                  heldCapPpb = minBigInt(heldCapPpb, (neededDirMicros * BASKET_SCALE_DENOM) / unfilledDirPlannedMicros)
                }
              }
            }
          }
        } else if (
          heldDirAnyUnderfilled &&
          heldDirPlannedMicros > 0n &&
          heldDirFillNotionalMicros < heldDirPlannedMicros
        ) {
          heldCapPpb = minBigInt(heldCapPpb, (heldDirFillNotionalMicros * BASKET_SCALE_DENOM) / heldDirPlannedMicros)
        }
      } else {
        for (const order of heldBasketOrders) {
          const pos = heldPositionBySymbol.get(order.symbol)
          if (pos === undefined || order.notionalMicros <= 0n) continue
          const absQtyAtoms = absBigInt(BigInt(pos.quantityAtoms))
          if (absQtyAtoms === 0n) continue
          const avgEntryMicros = BigInt(pos.averageEntryPriceMicros)
          const fillNotionalMicros = (absQtyAtoms * avgEntryMicros) / quantityScale
          const heldWholeShares = absQtyAtoms / quantityScale
          const unitPriceMicros = maxBigInt(avgEntryMicros, order.bracketMicros.entryLimitPriceMicros)
          if (
            fillNotionalMicros < order.notionalMicros &&
            (heldWholeShares + 1n) * unitPriceMicros <= order.notionalMicros
          ) {
            heldCapPpb = minBigInt(heldCapPpb, (fillNotionalMicros * BASKET_SCALE_DENOM) / order.notionalMicros)
          }
        }
      }

      // Compute analytic upper bound on proportional scale across gross, BP (150% shorts), net, and per-symbol caps.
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

      let upperPpb = heldCapPpb
      if (rawGross > 0n) {
        upperPpb = minBigInt(upperPpb, (effectiveRemainingGrossMicros * BASKET_SCALE_DENOM) / rawGross)
      }
      if (rawBp > 0n) {
        upperPpb = minBigInt(upperPpb, (clampNonNegative(capacity.buyingPowerMicros) * BASKET_SCALE_DENOM) / rawBp)
      }
      if (rawNet > 0n) {
        upperPpb = minBigInt(
          upperPpb,
          (clampNonNegative(effectiveMaxNetMicros - heldNetMicros) * BASKET_SCALE_DENOM) / rawNet,
        )
      } else if (rawNet < 0n) {
        upperPpb = minBigInt(
          upperPpb,
          (clampNonNegative(effectiveMaxNetMicros + heldNetMicros) * BASKET_SCALE_DENOM) / -rawNet,
        )
      } else if (absBigInt(heldNetMicros) > effectiveMaxNetMicros) {
        upperPpb = 0n
      }
      if (rawMaxLeg > 0n) {
        upperPpb = minBigInt(upperPpb, (effectiveMaxPerSymbolMicros * BASKET_SCALE_DENOM) / rawMaxLeg)
      }
      if (upperPpb <= 0n) return undefined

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
          let prefixNetAtEntry = heldNetMicros
          let prefixNetAtExposure = heldNetMicros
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
            const requestedShares = entryPriceMicros > 0n ? scaledNotionalMicros / entryPriceMicros : 0n
            const expectedLegShares = funded.perOrderMaxShares ?? requestedShares
            if (unfilledBasketOrders.length > 1 && shares < expectedLegShares) {
              anyDisproportionatelyClipped = true
            }
            const quoteRefMicros = quoteExposureReferenceMicros(observation, order, entryPriceMicros)
            const exposurePriceMicros =
              funded.tradeAnchoredEntryDecision?.recoveredFromWideIexSpread === true
                ? entryPriceMicros
                : maxBigInt(entryPriceMicros, quoteRefMicros)
            const legEntryNotionalMicros = shares * entryPriceMicros
            const legExposureMicros = shares * exposurePriceMicros
            if (legExposureMicros > effectiveMaxPerSymbolMicros) {
              fitsPerSymbol = false
            }

            let legBpMicros: bigint
            let legOpenRiskMicros: bigint
            if ('collateralMicros' in funded.exitPlan) {
              const sellFeesMicros = clampNonNegative(
                legEntryNotionalMicros - BigInt(funded.exitPlan.saleNetProceedsMicros),
              )
              legBpMicros =
                maxBigInt(BigInt(funded.exitPlan.collateralMicros), (legExposureMicros * 3n + 1n) / 2n) + sellFeesMicros
              legOpenRiskMicros = clampNonNegative(-BigInt(funded.exitPlan.estimatedStopPnlMicros))
            } else {
              const buyFeesMicros = clampNonNegative(
                BigInt(funded.exitPlan.acquisitionCostMicros) - legEntryNotionalMicros,
              )
              legBpMicros = maxBigInt(BigInt(funded.exitPlan.acquisitionCostMicros), legExposureMicros + buyFeesMicros)
              legOpenRiskMicros = clampNonNegative(
                BigInt(funded.exitPlan.acquisitionCostMicros) - BigInt(funded.exitPlan.estimatedStopNetMicros),
              )
            }
            if (
              capacity.perOrderRiskBudgetMicros !== undefined &&
              legOpenRiskMicros > capacity.perOrderRiskBudgetMicros
            ) {
              fitsPerSymbol = false
            }

            sumExposure += legExposureMicros
            sumBp += legBpMicros
            sumOpenRisk += legOpenRiskMicros
            if (isF1Plan) {
              if (order.tag === 'F1_MEGA_HEDGE') fundedHedgeNotionalMicros += legEntryNotionalMicros
              else fundedDirNotionalMicros += legEntryNotionalMicros
            }
            prefixNetAtEntry += order.side === 'SHORT' ? -legEntryNotionalMicros : legEntryNotionalMicros
            prefixNetAtExposure += order.side === 'SHORT' ? -legExposureMicros : legExposureMicros
            if (
              absBigInt(prefixNetAtEntry) > effectiveMaxNetMicros ||
              absBigInt(prefixNetAtExposure) > effectiveMaxNetMicros
            ) {
              fitsPrefixNet = false
            }
            entries.push({ order, funded, entryPriceMicros })
          }

          const complete = entries.length === unfilledBasketOrders.length
          const fitsAggregate =
            complete &&
            !anyDisproportionatelyClipped &&
            fitsPerSymbol &&
            fitsPrefixNet &&
            heldGrossMicros + sumExposure <= effectiveMaxGrossMicros &&
            sumBp <= capacity.buyingPowerMicros &&
            sumOpenRisk <= capacity.remainingOpenRiskMicros

          return {
            complete,
            entries,
            fitsAggregate,
            fundedHedgeNotionalMicros,
            fundedDirNotionalMicros,
          }
        })

      const f1DirSide = f1DirOrders[0]?.side
      const f1PairAdmitted = (candidate: {
        readonly fundedHedgeNotionalMicros: bigint
        readonly fundedDirNotionalMicros: bigint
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
            ...(isHeld(f1HedgeOrder)
              ? {}
              : {
                  unfilledHedgeNotionalMicros: candidate.fundedHedgeNotionalMicros,
                  minOrderNotionalMicros: f1MinOrderNotionalMicros,
                }),
          }).admitted)

      const evalAtUpper = yield* evaluateScaledBasket(upperPpb)
      if (!evalAtUpper.complete) return undefined
      if (evalAtUpper.fitsAggregate) {
        return f1PairAdmitted(evalAtUpper) ? evalAtUpper.entries[0]?.funded : undefined
      }

      let minOneSharePpb = 1n
      for (const { order, entryPriceMicros } of evalAtUpper.entries) {
        if (order.notionalMicros <= 0n || entryPriceMicros <= 0n) continue
        const neededNotional = ((entryPriceMicros + CENT_MICROS - 1n) / CENT_MICROS) * CENT_MICROS
        const legMinPpb = (neededNotional * BASKET_SCALE_DENOM + order.notionalMicros - 1n) / order.notionalMicros
        if (legMinPpb > minOneSharePpb) minOneSharePpb = legMinPpb
      }
      if (minOneSharePpb >= upperPpb) return undefined
      const evalAtMin = yield* evaluateScaledBasket(minOneSharePpb)
      if (!evalAtMin.fitsAggregate) return undefined

      let low = minOneSharePpb
      let high = upperPpb - 1n
      let bestEval = evalAtMin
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
      const observedP2 =
        options?.featureFlags?.xenonObservedRanking === true && pending.every((o) => o.tag.startsWith('P2_MID'))
      const rank = new Map(basket.admittedOrders.map((order, index) => [order.symbol, index]))
      const ranked = pending.toSorted((a, b) => {
        if (!observedP2) return (rank.get(a.symbol) ?? rank.size) - (rank.get(b.symbol) ?? rank.size)
        return Number(
          decisionsBySymbol[b.symbol]!.compositeQualityMicros - decisionsBySymbol[a.symbol]!.compositeQualityMicros,
        )
      })
      let fundedLegs: readonly XenonPlannedEnterOrder[] = []
      for (const choice of fundingChoices(ranked)) {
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
