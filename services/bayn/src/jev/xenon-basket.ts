import { xenonPaperEntryLimits } from './xenon-capital'
import type { BaynFeatureFlags } from '../feature-flags/catalog'
import { quantityScale } from '../quantity'
import { priceNumberToMicros } from '../strategy/execution-model/fixed-point'
import { XENON_TRIPLE_RISK_MULTIPLIER } from '../strategy/xenon-intraday-core/policy'
import {
  CENT_MICROS,
  notionalMicrosToUsd,
  scaleNotionalMicrosFloorToCents,
  scaleNotionalMicrosHalfToEvenToCents,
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
        ...(reconciled ? { reconciledFills: filledSet } : {}),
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
    const featureFlagOption = options?.featureFlags === undefined ? undefined : { featureFlags: options.featureFlags }

    const rejectUnfundedSymbols = (symbolsToReject: readonly string[]) => {
      fundedBySymbol.clear()
      for (const sym of symbolsToReject) {
        entryPlanRejections[sym] = 'NO_FUNDED_CANDIDATES'
        delete decisionsBySymbol[sym]
      }
      finalBasket = selectBasket()
    }

    const fundedBySymbol = new Map<string, { readonly notionalMicros: bigint; readonly funded: FundedXenonEntry }>()
    let finalBasket = basket
    for (let iteration = 0; iteration <= orders.length; iteration++) {
      if (!isV60) {
        let changed = false
        for (const order of finalBasket.admittedOrders) {
          if (filledSet.has(order.symbol) || heldDirectionBySymbol.get(order.symbol) === order.side) continue
          const prior = fundedBySymbol.get(order.symbol)
          if (prior !== undefined && prior.notionalMicros === order.notionalMicros) continue
          const ctx = contextBySymbol.get(order.symbol)
          const funded =
            ctx === undefined ? null : yield* fundV59Order(observation, capacity, order, ctx, featureFlagOption)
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
        continue
      }

      const heldBasketOrders: XenonPlannedEnterOrder[] = []
      const unfilledBasketOrders: XenonPlannedEnterOrder[] = []
      for (const order of finalBasket.admittedOrders) {
        if (filledSet.has(order.symbol) || heldDirectionBySymbol.get(order.symbol) === order.side) {
          heldBasketOrders.push(order)
        } else {
          unfilledBasketOrders.push(order)
        }
      }
      if (unfilledBasketOrders.length === 0) break

      // Derive held-fill scale ceiling so subsequent legs match already-filled notional ratios
      // instead of re-enlarging when equity or buying power changes between fills.
      let heldCapPpb = BASKET_SCALE_DENOM
      const admDirMicros = isF1Plan
        ? finalBasket.admittedOrders
            .filter((order) => order.tag !== 'F1_MEGA_HEDGE')
            .reduce((sum, order) => sum + order.notionalMicros, 0n)
        : 0n
      for (const order of heldBasketOrders) {
        const pos = heldPositionBySymbol.get(order.symbol)
        if (pos === undefined || order.notionalMicros <= 0n) continue
        const absQtyAtoms = absBigInt(BigInt(pos.quantityAtoms))
        if (absQtyAtoms === 0n) continue
        const avgEntryMicros = BigInt(pos.averageEntryPriceMicros)
        const expectedTargetMicros =
          isF1Plan && order.tag === 'F1_MEGA_HEDGE' && origF1DirMicros > 0n && admDirMicros < origF1DirMicros
            ? minBigInt(
                order.notionalMicros,
                scaleNotionalMicrosHalfToEvenToCents(order.notionalMicros, admDirMicros, origF1DirMicros),
              )
            : order.notionalMicros
        const fillNotionalMicros = (absQtyAtoms * avgEntryMicros) / quantityScale
        const heldWholeShares = absQtyAtoms / quantityScale
        const unitPriceMicros = maxBigInt(avgEntryMicros, order.bracketMicros.entryLimitPriceMicros)
        if (
          expectedTargetMicros > 0n &&
          fillNotionalMicros < expectedTargetMicros &&
          (heldWholeShares + 1n) * unitPriceMicros <= expectedTargetMicros
        ) {
          heldCapPpb = minBigInt(heldCapPpb, (fillNotionalMicros * BASKET_SCALE_DENOM) / expectedTargetMicros)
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
      if (upperPpb <= 0n) {
        rejectUnfundedSymbols(unfilledBasketOrders.map((order) => order.symbol))
        continue
      }

      const evaluateScaledBasket = (scalePpb: bigint) =>
        Result.gen(function* () {
          const failedSymbols: string[] = []
          const entries: {
            readonly order: XenonPlannedEnterOrder
            readonly funded: FundedXenonEntry
            readonly entryPriceMicros: bigint
          }[] = []
          let sumExposure = 0n
          let sumBp = 0n
          let sumOpenRisk = 0n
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
            if (scaledNotionalMicros <= 0n) {
              failedSymbols.push(order.symbol)
              continue
            }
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
            if (funded === null) {
              failedSymbols.push(order.symbol)
              continue
            }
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

          const fitsAggregate =
            failedSymbols.length === 0 &&
            !anyDisproportionatelyClipped &&
            fitsPerSymbol &&
            fitsPrefixNet &&
            heldGrossMicros + sumExposure <= effectiveMaxGrossMicros &&
            sumBp <= capacity.buyingPowerMicros &&
            sumOpenRisk <= capacity.remainingOpenRiskMicros

          return { failedSymbols, entries, fitsAggregate }
        })

      const commitFundedEntries = (
        entries: readonly { readonly order: XenonPlannedEnterOrder; readonly funded: FundedXenonEntry }[],
      ) => {
        fundedBySymbol.clear()
        for (const { order, funded } of entries) {
          fundedBySymbol.set(order.symbol, { notionalMicros: order.notionalMicros, funded })
        }
      }

      const evalAtUpper = yield* evaluateScaledBasket(upperPpb)
      if (evalAtUpper.failedSymbols.length > 0) {
        rejectUnfundedSymbols(evalAtUpper.failedSymbols)
        continue
      }
      if (evalAtUpper.fitsAggregate) {
        commitFundedEntries(evalAtUpper.entries)
        break
      }

      let minOneSharePpb = 1n
      for (const { order, entryPriceMicros } of evalAtUpper.entries) {
        if (order.notionalMicros <= 0n || entryPriceMicros <= 0n) continue
        const neededNotional = ((entryPriceMicros + CENT_MICROS - 1n) / CENT_MICROS) * CENT_MICROS
        const legMinPpb = (neededNotional * BASKET_SCALE_DENOM + order.notionalMicros - 1n) / order.notionalMicros
        if (legMinPpb > minOneSharePpb) minOneSharePpb = legMinPpb
      }
      if (minOneSharePpb >= upperPpb) {
        rejectUnfundedSymbols(unfilledBasketOrders.map((order) => order.symbol))
        continue
      }
      const evalAtMin = yield* evaluateScaledBasket(minOneSharePpb)
      if (!evalAtMin.fitsAggregate) {
        rejectUnfundedSymbols(
          evalAtMin.failedSymbols.length > 0
            ? evalAtMin.failedSymbols
            : unfilledBasketOrders.map((order) => order.symbol),
        )
        continue
      }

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
      commitFundedEntries(bestEval.entries)
      break
    }
    for (const symbol of Object.keys(finalBasket.droppedReasons)) {
      if (reconciled && !contextBySymbol.has(symbol)) continue
      entryPlanRejections[symbol] ??= Object.hasOwn(basket.droppedReasons, symbol)
        ? 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS'
        : 'NO_FUNDED_CANDIDATES'
    }

    const prioritizeByJevEvidence =
      isV60 &&
      options?.featureFlags?.xenonObservedRanking === true &&
      finalBasket.admittedOrders.length > 0 &&
      finalBasket.admittedOrders.every((order) => order.tag.startsWith('P2_MID'))
    const funded = selectExecutableFundedOrder({
      admittedOrders: finalBasket.admittedOrders,
      filledSet,
      heldSymbols,
      fundedBySymbol,
      decisionsBySymbol,
      prioritizeByJevEvidence,
    })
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

function selectExecutableFundedOrder(input: {
  readonly admittedOrders: readonly XenonPlannedEnterOrder[]
  readonly filledSet: ReadonlySet<string>
  readonly heldSymbols: ReadonlySet<string>
  readonly fundedBySymbol: ReadonlyMap<string, { readonly notionalMicros: bigint; readonly funded: FundedXenonEntry }>
  readonly decisionsBySymbol: Readonly<Record<string, BasketLegDecision>>
  readonly prioritizeByJevEvidence: boolean
}): FundedXenonEntry | undefined {
  let bestFunded: FundedXenonEntry | undefined
  let bestQualityMicros: bigint | undefined
  for (const order of input.admittedOrders) {
    if (input.filledSet.has(order.symbol) || input.heldSymbols.has(order.symbol)) continue
    const verified = input.fundedBySymbol.get(order.symbol)
    if (verified === undefined || verified.notionalMicros !== order.notionalMicros) continue
    if (!input.prioritizeByJevEvidence) return verified.funded
    const decision = input.decisionsBySymbol[order.symbol]
    const qualityMicros = decision?.admitted === true ? decision.compositeQualityMicros : undefined
    if (bestFunded === undefined) {
      bestFunded = verified.funded
      bestQualityMicros = qualityMicros
      continue
    }
    if (qualityMicros !== undefined && (bestQualityMicros === undefined || qualityMicros > bestQualityMicros)) {
      bestFunded = verified.funded
      bestQualityMicros = qualityMicros
    }
  }
  return bestFunded
}
