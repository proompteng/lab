import { Result } from 'effect'

import { cryptoMaximumTakerFeeBps } from '../broker/crypto-fees'
import { quantityScale } from '../quantity'
import { calculateSessionFees } from '../strategy/execution-model/fees'
import { jevExitLimitValue } from './liquidation-economics'
import type { JevProtocolMaterial } from './protocol'
import { isJevProtocolV62OrNewer, type ProtocolVersionInput } from './protocol-features'
import { shortCoverCostMicros } from './short-entry'

export type ConservativeXenonEntryEconomics = {
  readonly quantityAtoms: bigint
  readonly notionalMicros: bigint
  readonly exposureNotionalMicros: bigint
  readonly entryFeeMicros: bigint
  readonly roundTripFeeMicros: bigint
  readonly conservativeStopLossMicros: bigint
  readonly requiredBuyingPowerMicros: bigint
} & (
  | {
      readonly side: 'SHORT'
      readonly saleNetProceedsMicros: bigint
      readonly collateralMicros: bigint
      readonly stopCoverCostMicros: bigint
    }
  | {
      readonly side: 'LONG'
      readonly acquisitionCostMicros: bigint
      readonly stopExit: Result.Result.Success<ReturnType<typeof jevExitLimitValue>>
    }
)

export const conservativeXenonEntryEconomics = (input: {
  readonly protocol: JevProtocolMaterial
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly feeAt: string
  readonly entryPriceMicros: bigint
  readonly exposurePriceMicros: bigint
  readonly stopLimitPriceMicros: bigint
  readonly shares: bigint
}) =>
  Result.gen(function* () {
    const short = input.side === 'SHORT'
    const quantityAtoms = input.shares * quantityScale
    const notionalMicros = input.shares * input.entryPriceMicros
    const exposureNotionalMicros = input.shares * input.exposurePriceMicros
    const feesAt = (value: bigint) =>
      calculateSessionFees(
        [{ symbol: input.symbol, side: short ? 'sell' : 'buy', quantityAtoms, notionalMicros: value }],
        input.protocol.executionModel,
        1_000_000n,
        cryptoMaximumTakerFeeBps,
        input.feeAt,
      )
    const entryFees = yield* feesAt(notionalMicros)
    // The worst short proceeds and the highest collateral debit occur at opposite prices.
    const fundingNotional = exposureNotionalMicros > notionalMicros ? exposureNotionalMicros : notionalMicros
    const fundingFees = fundingNotional === notionalMicros ? entryFees : yield* feesAt(fundingNotional)
    const requiredBuyingPowerMicros =
      (short ? (fundingNotional * 3n + 1n) / 2n : fundingNotional) + fundingFees.cashMicros
    if (short) {
      const saleNetProceedsMicros = notionalMicros - entryFees.cashMicros
      const collateralMicros = (notionalMicros * 3n + 1n) / 2n
      const stopCoverCostMicrosValue = yield* shortCoverCostMicros({
        protocol: input.protocol,
        symbol: input.symbol,
        feeAt: input.feeAt,
        quantityAtoms,
        priceMicros: input.stopLimitPriceMicros,
      })
      const conservativeStopLossMicros =
        stopCoverCostMicrosValue > saleNetProceedsMicros ? stopCoverCostMicrosValue - saleNetProceedsMicros : 0n
      const stopNotionalMicros = (quantityAtoms * input.stopLimitPriceMicros + quantityScale - 1n) / quantityScale
      const stopCoverFeeMicros =
        stopCoverCostMicrosValue > stopNotionalMicros ? stopCoverCostMicrosValue - stopNotionalMicros : 0n
      const result: ConservativeXenonEntryEconomics = {
        side: 'SHORT',
        quantityAtoms,
        notionalMicros,
        exposureNotionalMicros,
        entryFeeMicros: entryFees.cashMicros,
        roundTripFeeMicros: entryFees.cashMicros + stopCoverFeeMicros,
        conservativeStopLossMicros,
        requiredBuyingPowerMicros,
        saleNetProceedsMicros,
        collateralMicros,
        stopCoverCostMicros: stopCoverCostMicrosValue,
      }
      return result
    }
    const acquisitionCostMicros = notionalMicros + entryFees.cashMicros
    const stopExit = yield* jevExitLimitValue({
      protocol: input.protocol,
      symbol: input.symbol,
      feeAt: input.feeAt,
      quantityAtoms,
      limitPriceMicros: input.stopLimitPriceMicros,
    })
    const conservativeStopLossMicros =
      acquisitionCostMicros > stopExit.conservativeNetMicros
        ? acquisitionCostMicros - stopExit.conservativeNetMicros
        : 0n
    const result: ConservativeXenonEntryEconomics = {
      side: 'LONG',
      quantityAtoms,
      notionalMicros,
      exposureNotionalMicros,
      entryFeeMicros: entryFees.cashMicros,
      roundTripFeeMicros: entryFees.cashMicros + stopExit.feesMicros,
      conservativeStopLossMicros,
      requiredBuyingPowerMicros,
      acquisitionCostMicros,
      stopExit,
    }
    return result
  })

/** Binds the conservative exposure reference price for both LONG (ask) and SHORT (bid) directions. */
export const conservativeXenonExposurePriceMicros = (input: {
  readonly side: 'LONG' | 'SHORT'
  readonly entryPriceMicros: bigint
  readonly bidMicros: bigint
  readonly askMicros: bigint
  readonly recoveredWideQuote: boolean
}): bigint => {
  if (input.recoveredWideQuote) return input.entryPriceMicros
  const refMicros = input.side === 'SHORT' ? input.bidMicros : input.askMicros
  return refMicros > input.entryPriceMicros ? refMicros : input.entryPriceMicros
}

/** Finds the maximal whole-share quantity fitting exposure, conservative stop-limit risk, optional BP, and minima. */
export const maxExecutableV60Shares = (input: {
  readonly protocol: JevProtocolMaterial
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly feeAt: string
  readonly entryPriceMicros: bigint
  readonly exposurePriceMicros: bigint
  readonly stopLimitPriceMicros: bigint
  readonly upperShares: bigint
  readonly maxSymbolExposureMicros: bigint
  readonly riskBudgetMicros: bigint
  readonly buyingPowerMicros?: bigint
  readonly minimumBuyNotionalMicros?: bigint
}) =>
  Result.gen(function* () {
    const perSharePriceRisk =
      input.side === 'SHORT'
        ? input.stopLimitPriceMicros - input.entryPriceMicros
        : input.entryPriceMicros - input.stopLimitPriceMicros
    if (
      input.upperShares <= 0n ||
      input.entryPriceMicros <= 0n ||
      input.exposurePriceMicros < input.entryPriceMicros ||
      input.maxSymbolExposureMicros <= 0n ||
      input.riskBudgetMicros <= 0n ||
      perSharePriceRisk <= 0n ||
      (input.buyingPowerMicros !== undefined && input.buyingPowerMicros <= 0n)
    ) {
      return { shares: 0n, econ: undefined as ConservativeXenonEntryEconomics | undefined }
    }
    let upper = input.upperShares
    const maxExposureShares = input.maxSymbolExposureMicros / input.exposurePriceMicros
    if (maxExposureShares < upper) upper = maxExposureShares
    const maxRiskShares = input.riskBudgetMicros / perSharePriceRisk
    if (maxRiskShares < upper) upper = maxRiskShares
    if (input.buyingPowerMicros !== undefined) {
      const maxBpShares =
        input.side === 'SHORT'
          ? (input.buyingPowerMicros * 2n) / (3n * input.exposurePriceMicros)
          : input.buyingPowerMicros / input.exposurePriceMicros
      if (maxBpShares < upper) upper = maxBpShares
    }
    if (upper <= 0n) {
      return { shares: 0n, econ: undefined as ConservativeXenonEntryEconomics | undefined }
    }
    const evalAt = (shares: bigint) =>
      conservativeXenonEntryEconomics({
        protocol: input.protocol,
        symbol: input.symbol,
        side: input.side,
        feeAt: input.feeAt,
        entryPriceMicros: input.entryPriceMicros,
        exposurePriceMicros: input.exposurePriceMicros,
        stopLimitPriceMicros: input.stopLimitPriceMicros,
        shares,
      })
    const fits = (econ: ConservativeXenonEntryEconomics): boolean =>
      econ.conservativeStopLossMicros <= input.riskBudgetMicros &&
      econ.exposureNotionalMicros <= input.maxSymbolExposureMicros &&
      (input.buyingPowerMicros === undefined || econ.requiredBuyingPowerMicros <= input.buyingPowerMicros)
    const finalize = (shares: bigint, econ: ConservativeXenonEntryEconomics | undefined) => {
      if (shares <= 0n || econ === undefined) {
        return { shares: 0n, econ: undefined as ConservativeXenonEntryEconomics | undefined }
      }
      if (input.minimumBuyNotionalMicros !== undefined) {
        const meetsMin =
          econ.side === 'SHORT'
            ? econ.saleNetProceedsMicros > 0n
            : econ.notionalMicros >= input.minimumBuyNotionalMicros
        if (!meetsMin) {
          return { shares: 0n, econ: undefined as ConservativeXenonEntryEconomics | undefined }
        }
      }
      return { shares, econ }
    }
    const upperEcon = yield* evalAt(upper)
    if (fits(upperEcon)) return finalize(upper, upperEcon)
    let low = 0n
    let high = upper - 1n
    let bestShares = 0n
    let bestEcon: ConservativeXenonEntryEconomics | undefined
    while (low < high) {
      const mid = (low + high + 1n) / 2n
      const econ = yield* evalAt(mid)
      if (fits(econ)) {
        low = mid
        bestShares = mid
        bestEcon = econ
      } else {
        high = mid - 1n
      }
    }
    return finalize(bestShares, bestEcon)
  })

export const V60_P2_BPS_MICROS = 1_000_000n
export const V60_P2_MIN_ALLOCATION_WEIGHT_MICROS = 1_000n
export const V60_P2_MAX_ALLOCATION_WEIGHT_MICROS = 2_000_000n

/**
 * Dormant `bayn.jev.protocol.v62` late-stage 30m P2 overextension penalty:
 * Starts penalizing aligned 30m moves beyond `0.50 * ATR10` (fallback `150 bp`)
 * and ramps linearly to a `75%` gross-edge haircut at `>= 1.00 * ATR10` (fallback `300 bp`).
 */
export const V62_P2_OVEREXTENSION_POLICY = Object.freeze({
  schemaVersion: 'bayn.v62-p2-overextension-policy.v1' as const,
  startAtrFractionBps: 5_000n,
  capAtrFractionBps: 10_000n,
  fallbackStartBps: 150n,
  fallbackCapBps: 300n,
  maxPenaltyShareBps: 7_500n,
})

export interface V60P2LegAllocationWeight {
  readonly costAdjustedEdgeBpsMicros: bigint | null
  readonly qualityFactorMicros: bigint
  readonly weightMicros: bigint
  readonly weightFloorApplied: boolean
  readonly rejectedNonPositiveEdge?: boolean
  readonly overextensionPenaltyBpsMicros?: bigint
}

const minBigIntEcon = (a: bigint, b: bigint): bigint => (a < b ? a : b)
const clampBigInt = (value: bigint, lo: bigint, hi: bigint): bigint => (value < lo ? lo : value > hi ? hi : value)

/**
 * Computes a signed, cost-adjusted causal heuristic allocation weight for a V60/V62 P2 leg.
 * - Under `v61` and earlier: preserves negative/absent edge semantics with the legacy `1_000n` water-fill floor.
 * - Under dormant `v62` (`isJevProtocolV62OrNewer`): applies the late-stage 30m overextension penalty and
 *   hard-rejects legs with `costAdjustedEdgeBpsMicros <= 0n` (`weightMicros = 0n`, no artificial `1_000n` floor).
 */
export const computeV60P2LegAllocationWeight = (input: {
  readonly alignedReturnBpsMicros: bigint | undefined
  readonly spreadBpsMicros: bigint
  readonly roundTripFeeBpsMicros: bigint
  readonly stopDistanceBps: bigint
  readonly compositeQualityMicros: bigint
  readonly horizonScaleMicros?: bigint
  readonly protocol?: ProtocolVersionInput
  readonly atr10Bps?: bigint
}): V60P2LegAllocationWeight => {
  const isV62 = input.protocol !== undefined && isJevProtocolV62OrNewer(input.protocol)
  const horizonScaleMicros =
    input.horizonScaleMicros === undefined
      ? V60_P2_BPS_MICROS
      : clampBigInt(input.horizonScaleMicros, 0n, V60_P2_BPS_MICROS)
  const roundTripSpreadCost = input.spreadBpsMicros > 0n ? input.spreadBpsMicros * 2n : 0n
  const feeCost = input.roundTripFeeBpsMicros > 0n ? input.roundTripFeeBpsMicros : 0n
  const scaledAlignedReturnBpsMicros =
    input.alignedReturnBpsMicros === undefined
      ? null
      : (input.alignedReturnBpsMicros * horizonScaleMicros) / V60_P2_BPS_MICROS
  const qualityFactorMicros = clampBigInt(input.compositeQualityMicros, 0n, 1_000_000n)

  if (isV62) {
    let overextensionPenaltyBpsMicros = 0n
    if (
      input.alignedReturnBpsMicros !== undefined &&
      input.alignedReturnBpsMicros > 0n &&
      scaledAlignedReturnBpsMicros !== null &&
      scaledAlignedReturnBpsMicros > 0n
    ) {
      const hasAtr = input.atr10Bps !== undefined && input.atr10Bps > 0n
      const startThresholdBpsMicros = hasAtr
        ? (input.atr10Bps! * V62_P2_OVEREXTENSION_POLICY.startAtrFractionBps * V60_P2_BPS_MICROS) / 10_000n
        : V62_P2_OVEREXTENSION_POLICY.fallbackStartBps * V60_P2_BPS_MICROS
      const capThresholdBpsMicros = hasAtr
        ? (input.atr10Bps! * V62_P2_OVEREXTENSION_POLICY.capAtrFractionBps * V60_P2_BPS_MICROS) / 10_000n
        : V62_P2_OVEREXTENSION_POLICY.fallbackCapBps * V60_P2_BPS_MICROS
      if (input.alignedReturnBpsMicros > startThresholdBpsMicros && capThresholdBpsMicros > startThresholdBpsMicros) {
        const excessSpan = capThresholdBpsMicros - startThresholdBpsMicros
        const excessFractionMicros = clampBigInt(
          ((input.alignedReturnBpsMicros - startThresholdBpsMicros) * 1_000_000n) / excessSpan,
          0n,
          1_000_000n,
        )
        overextensionPenaltyBpsMicros =
          (scaledAlignedReturnBpsMicros * excessFractionMicros * V62_P2_OVEREXTENSION_POLICY.maxPenaltyShareBps) /
          (1_000_000n * 10_000n)
      }
    }
    const costAdjustedEdgeBpsMicros =
      scaledAlignedReturnBpsMicros === null
        ? null
        : scaledAlignedReturnBpsMicros - overextensionPenaltyBpsMicros - (roundTripSpreadCost + feeCost)
    if (costAdjustedEdgeBpsMicros === null || costAdjustedEdgeBpsMicros <= 0n || qualityFactorMicros <= 0n) {
      return {
        costAdjustedEdgeBpsMicros,
        qualityFactorMicros,
        weightMicros: 0n,
        weightFloorApplied: false,
        rejectedNonPositiveEdge: true,
        overextensionPenaltyBpsMicros,
      }
    }
    const stopDistanceBpsMicros = (input.stopDistanceBps > 50n ? input.stopDistanceBps : 50n) * V60_P2_BPS_MICROS
    const rawWeightMicros = (costAdjustedEdgeBpsMicros * qualityFactorMicros) / stopDistanceBpsMicros
    const weightMicros = clampBigInt(
      rawWeightMicros > 0n ? rawWeightMicros : 1n,
      1n,
      V60_P2_MAX_ALLOCATION_WEIGHT_MICROS,
    )
    return {
      costAdjustedEdgeBpsMicros,
      qualityFactorMicros,
      weightMicros,
      weightFloorApplied: false,
      rejectedNonPositiveEdge: false,
      overextensionPenaltyBpsMicros,
    }
  }

  const costAdjustedEdgeBpsMicros =
    scaledAlignedReturnBpsMicros === null ? null : scaledAlignedReturnBpsMicros - (roundTripSpreadCost + feeCost)
  if (costAdjustedEdgeBpsMicros === null || costAdjustedEdgeBpsMicros <= 0n || qualityFactorMicros <= 0n) {
    return {
      costAdjustedEdgeBpsMicros,
      qualityFactorMicros,
      weightMicros: V60_P2_MIN_ALLOCATION_WEIGHT_MICROS,
      weightFloorApplied: true,
    }
  }
  const stopDistanceBpsMicros = (input.stopDistanceBps > 50n ? input.stopDistanceBps : 50n) * V60_P2_BPS_MICROS
  const rawWeightMicros = (costAdjustedEdgeBpsMicros * qualityFactorMicros) / stopDistanceBpsMicros
  const weightFloorApplied = rawWeightMicros < V60_P2_MIN_ALLOCATION_WEIGHT_MICROS
  const weightMicros = clampBigInt(
    rawWeightMicros,
    V60_P2_MIN_ALLOCATION_WEIGHT_MICROS,
    V60_P2_MAX_ALLOCATION_WEIGHT_MICROS,
  )
  return { costAdjustedEdgeBpsMicros, qualityFactorMicros, weightMicros, weightFloorApplied }
}

/**
 * Signed causal cost-adjusted score (in micros) for an allocated V60 P2 leg.
 * Not a profit forecast; returns null when directional return input is absent or notional <= 0.
 */
export const causalV60P2CostAdjustedScoreMicros = (input: {
  readonly allocatedNotionalMicros: bigint
  readonly costAdjustedEdgeBpsMicros: bigint | null
  readonly qualityFactorMicros: bigint
}): bigint | null => {
  if (input.costAdjustedEdgeBpsMicros === null || input.allocatedNotionalMicros <= 0n) return null
  return (
    (input.allocatedNotionalMicros * input.costAdjustedEdgeBpsMicros * input.qualityFactorMicros) /
    (10_000n * V60_P2_BPS_MICROS * 1_000_000n)
  )
}

export interface V60P2WaterfillLegInput {
  readonly symbol: string
  readonly entryPriceMicros: bigint
  readonly exposurePriceMicros: bigint
  readonly stopLimitPriceMicros: bigint
  readonly maxShares: bigint
  readonly standaloneEcon: ConservativeXenonEntryEconomics
  readonly maxSymbolExposureMicros: bigint
  readonly perOrderRiskBudgetMicros: bigint
  readonly minimumBuyNotionalMicros: bigint
  readonly weightMicros: bigint
}

export interface V60P2WaterfillLegResult {
  readonly shares: bigint
  readonly econ: ConservativeXenonEntryEconomics
}

/**
 * Deterministic BigInt water-filling allocator across eligible V60 P2 legs.
 * Caps any leg bound by executable liquidity or 210bp per-order risk and redistributes
 * surplus risk/exposure/buying-power headroom to remaining uncapped legs.
 * Returns null if any leg cannot hold at least 1 whole viable share under the joint caps.
 */
export const allocateV60P2WaterfillShares = (input: {
  readonly protocol: JevProtocolMaterial
  readonly feeAt: string
  readonly side: 'LONG' | 'SHORT'
  readonly legs: readonly V60P2WaterfillLegInput[]
  readonly riskBudgetMicros: bigint
  readonly buyingPowerMicros: bigint
  readonly exposureBudgetMicros: bigint
}) =>
  Result.gen(function* () {
    const { protocol, feeAt, side, legs, riskBudgetMicros, buyingPowerMicros, exposureBudgetMicros } = input
    if (legs.length === 0 || riskBudgetMicros <= 0n || buyingPowerMicros <= 0n || exposureBudgetMicros <= 0n) {
      return null
    }
    for (const leg of legs) {
      if (leg.maxShares <= 0n || leg.weightMicros <= 0n) return null
    }

    const fitLeg = (
      leg: V60P2WaterfillLegInput,
      upperShares: bigint,
      legRiskBudget: bigint,
      legExposureBudget: bigint,
      legBpBudget: bigint,
    ) =>
      maxExecutableV60Shares({
        protocol,
        symbol: leg.symbol,
        side,
        feeAt,
        entryPriceMicros: leg.entryPriceMicros,
        exposurePriceMicros: leg.exposurePriceMicros,
        stopLimitPriceMicros: leg.stopLimitPriceMicros,
        upperShares,
        maxSymbolExposureMicros: minBigIntEcon(leg.maxSymbolExposureMicros, legExposureBudget),
        riskBudgetMicros: minBigIntEcon(leg.perOrderRiskBudgetMicros, legRiskBudget),
        buyingPowerMicros: legBpBudget,
        minimumBuyNotionalMicros: leg.minimumBuyNotionalMicros,
      })

    const evalLegAt = (leg: V60P2WaterfillLegInput, shares: bigint) =>
      conservativeXenonEntryEconomics({
        protocol,
        symbol: leg.symbol,
        side,
        feeAt,
        entryPriceMicros: leg.entryPriceMicros,
        exposurePriceMicros: leg.exposurePriceMicros,
        stopLimitPriceMicros: leg.stopLimitPriceMicros,
        shares,
      })

    const results: (V60P2WaterfillLegResult | undefined)[] = legs.map(() => undefined)
    const totals = () => {
      let risk = 0n
      let exposure = 0n
      let bp = 0n
      for (const r of results) {
        if (r === undefined) continue
        risk += r.econ.conservativeStopLossMicros
        exposure += r.econ.exposureNotionalMicros
        bp += r.econ.requiredBuyingPowerMicros
      }
      return { risk, exposure, bp }
    }

    const sweepOrder = legs
      .map((_, idx) => idx)
      .toSorted((a, b) => {
        const diff = legs[b]!.weightMicros - legs[a]!.weightMicros
        if (diff !== 0n) return diff > 0n ? 1 : -1
        return a - b
      })

    const sweepResiduals = (upperCaps: readonly bigint[]) =>
      Result.gen(function* () {
        for (const i of sweepOrder) {
          const cur = results[i]
          const leg = legs[i]!
          const upper = upperCaps[i]!
          if (cur === undefined || cur.shares >= upper) continue
          const used = totals()
          const remRisk = riskBudgetMicros - used.risk
          const remExposure = exposureBudgetMicros - used.exposure
          const remBp = buyingPowerMicros - used.bp
          if (remRisk <= 0n || remExposure <= 0n || remBp <= 0n) break
          const expanded = yield* fitLeg(
            leg,
            upper,
            cur.econ.conservativeStopLossMicros + remRisk,
            cur.econ.exposureNotionalMicros + remExposure,
            cur.econ.requiredBuyingPowerMicros + remBp,
          )
          if (expanded.shares > cur.shares && expanded.econ !== undefined) {
            results[i] = { shares: expanded.shares, econ: expanded.econ }
          }
        }
      })

    // Reserve each leg's minimum viable whole-share floor before splitting surplus budgets
    // so differently priced legs (e.g. $500 + $100 with $650 BP) never falsely drop to 0 shares.
    const minSharesByIdx: bigint[] = []
    const minEconByIdx: ConservativeXenonEntryEconomics[] = []
    let floorRiskSum = 0n
    let floorExposureSum = 0n
    let floorBpSum = 0n
    for (const leg of legs) {
      const minShares =
        side === 'SHORT' || leg.entryPriceMicros >= leg.minimumBuyNotionalMicros
          ? 1n
          : (leg.minimumBuyNotionalMicros + leg.entryPriceMicros - 1n) / leg.entryPriceMicros
      if (minShares <= 0n || minShares > leg.maxShares) return null
      const minEcon = yield* evalLegAt(leg, minShares)
      if (
        minEcon.conservativeStopLossMicros > leg.perOrderRiskBudgetMicros ||
        minEcon.exposureNotionalMicros > leg.maxSymbolExposureMicros ||
        (minEcon.side === 'SHORT' && minEcon.saleNetProceedsMicros <= 0n)
      ) {
        return null
      }
      minSharesByIdx.push(minShares)
      minEconByIdx.push(minEcon)
      floorRiskSum += minEcon.conservativeStopLossMicros
      floorExposureSum += minEcon.exposureNotionalMicros
      floorBpSum += minEcon.requiredBuyingPowerMicros
    }
    if (floorRiskSum > riskBudgetMicros || floorExposureSum > exposureBudgetMicros || floorBpSum > buyingPowerMicros) {
      return null
    }

    // Phase 1: Risk water-filling across standalone executable ceilings with floor reservation.
    let active = legs.map((_, idx) => idx)
    let remRisk = riskBudgetMicros
    while (active.length > 0) {
      let totalW = 0n
      let activeFloorRisk = 0n
      for (const i of active) {
        totalW += legs[i]!.weightMicros
        activeFloorRisk += minEconByIdx[i]!.conservativeStopLossMicros
      }
      if (totalW <= 0n || remRisk < activeFloorRisk) return null
      const surplusRisk = remRisk - activeFloorRisk
      const saturated: number[] = []
      for (const i of active) {
        const leg = legs[i]!
        const targetRisk = minEconByIdx[i]!.conservativeStopLossMicros + (surplusRisk * leg.weightMicros) / totalW
        if (leg.standaloneEcon.conservativeStopLossMicros <= targetRisk) {
          saturated.push(i)
        }
      }
      if (saturated.length === 0) {
        for (const i of active) {
          const leg = legs[i]!
          const targetRisk = minEconByIdx[i]!.conservativeStopLossMicros + (surplusRisk * leg.weightMicros) / totalW
          const fitted = yield* fitLeg(leg, leg.maxShares, targetRisk, leg.maxSymbolExposureMicros, buyingPowerMicros)
          if (fitted.shares < minSharesByIdx[i]! || fitted.econ === undefined) {
            results[i] = { shares: minSharesByIdx[i]!, econ: minEconByIdx[i]! }
          } else {
            results[i] = { shares: fitted.shares, econ: fitted.econ }
          }
        }
        break
      }
      for (const i of saturated) {
        const leg = legs[i]!
        results[i] = { shares: leg.maxShares, econ: leg.standaloneEcon }
        remRisk -= leg.standaloneEcon.conservativeStopLossMicros
      }
      const saturatedSet = new Set(saturated)
      active = active.filter((i) => !saturatedSet.has(i))
    }

    // Residual risk sweep to avoid stranding whole shares after integer division.
    const standaloneCaps = legs.map((l) => l.maxShares)
    yield* sweepResiduals(standaloneCaps)

    // Phase 2: Water-fill any violated exposure or buying-power aggregate constraint
    // with minimum viable floor reservation and without shrinking already-fitting legs.
    const metricOf = (econ: ConservativeXenonEntryEconomics, kind: 'exposure' | 'bp'): bigint =>
      kind === 'exposure' ? econ.exposureNotionalMicros : econ.requiredBuyingPowerMicros

    for (const kind of ['exposure', 'bp'] as const) {
      const limit = kind === 'exposure' ? exposureBudgetMicros : buyingPowerMicros
      const curTotals = totals()
      const currentSum = kind === 'exposure' ? curTotals.exposure : curTotals.bp
      if (currentSum <= limit) continue

      const upperSharesByIdx = results.map((r) => r?.shares ?? 0n)
      const currentEcons = results.map((r) => r!.econ)
      let activeIdx = legs.map((_, idx) => idx)
      let remBudget = limit
      while (activeIdx.length > 0) {
        let totalW = 0n
        let activeFloor = 0n
        for (const i of activeIdx) {
          totalW += legs[i]!.weightMicros
          activeFloor += metricOf(minEconByIdx[i]!, kind)
        }
        if (totalW <= 0n || remBudget < activeFloor) return null
        const surplusBudget = remBudget - activeFloor
        const saturated: number[] = []
        for (const i of activeIdx) {
          const leg = legs[i]!
          const target = metricOf(minEconByIdx[i]!, kind) + (surplusBudget * leg.weightMicros) / totalW
          if (metricOf(currentEcons[i]!, kind) <= target) {
            saturated.push(i)
          }
        }
        if (saturated.length === 0) {
          for (const i of activeIdx) {
            const leg = legs[i]!
            const target = metricOf(minEconByIdx[i]!, kind) + (surplusBudget * leg.weightMicros) / totalW
            const fitted = yield* fitLeg(
              leg,
              upperSharesByIdx[i]!,
              leg.perOrderRiskBudgetMicros,
              kind === 'exposure' ? target : leg.maxSymbolExposureMicros,
              kind === 'bp' ? target : buyingPowerMicros,
            )
            if (fitted.shares < minSharesByIdx[i]! || fitted.econ === undefined) {
              results[i] = { shares: minSharesByIdx[i]!, econ: minEconByIdx[i]! }
            } else {
              results[i] = { shares: fitted.shares, econ: fitted.econ }
            }
          }
          break
        }
        for (const i of saturated) {
          results[i] = { shares: upperSharesByIdx[i]!, econ: currentEcons[i]! }
          remBudget -= metricOf(currentEcons[i]!, kind)
        }
        const saturatedSet = new Set(saturated)
        activeIdx = activeIdx.filter((i) => !saturatedSet.has(i))
      }

      // Sweep against standalone ceilings so risk released by a BP/exposure cut can expand uncapped peers.
      yield* sweepResiduals(standaloneCaps)
    }

    // Final invariant verification and re-evaluation consistency check.
    const finalMap = new Map<string, V60P2WaterfillLegResult>()
    let sumRisk = 0n
    let sumExposure = 0n
    let sumBp = 0n
    for (let i = 0; i < legs.length; i++) {
      const leg = legs[i]!
      const r = results[i]
      if (r === undefined || r.shares <= 0n || r.shares > leg.maxShares) return null
      const econ = r.shares === leg.maxShares ? leg.standaloneEcon : yield* evalLegAt(leg, r.shares)
      if (
        econ.conservativeStopLossMicros > leg.perOrderRiskBudgetMicros ||
        econ.exposureNotionalMicros > leg.maxSymbolExposureMicros
      ) {
        return null
      }
      sumRisk += econ.conservativeStopLossMicros
      sumExposure += econ.exposureNotionalMicros
      sumBp += econ.requiredBuyingPowerMicros
      finalMap.set(leg.symbol, { shares: r.shares, econ })
    }
    if (sumRisk > riskBudgetMicros || sumExposure > exposureBudgetMicros || sumBp > buyingPowerMicros) {
      return null
    }
    return finalMap
  })
