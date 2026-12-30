import { Result } from 'effect'

import { cryptoMaximumTakerFeeBps } from '../broker/crypto-fees'
import { quantityScale } from '../quantity'
import { calculateSessionFees } from '../strategy/execution-model/fees'
import { jevExitLimitValue } from './liquidation-economics'
import type { JevProtocolMaterial } from './protocol'
import { shortCoverCostMicros } from './short-entry'
import type { ShortFundedExitPlan } from './short-exit-plan'
import type { JevFundedExitPlan } from './strategy-exit-plan'

export type ConservativeXenonEntryEconomics = {
  readonly quantityAtoms: bigint
  readonly notionalMicros: bigint
  readonly exposureNotionalMicros: bigint
  readonly entryFeeMicros: bigint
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
      const result: ConservativeXenonEntryEconomics = {
        side: 'SHORT',
        quantityAtoms,
        notionalMicros,
        exposureNotionalMicros,
        entryFeeMicros: entryFees.cashMicros,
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

/** Executable net-dollar and stop-loss summary for one funded leg or an aggregated basket choice. */
export interface XenonExecutableExpectancy {
  readonly shares: bigint
  readonly fillableShares: bigint
  readonly stopLossMicros: bigint
  readonly targetNetMicros: bigint
  readonly crossingSpreadMicros: bigint
  readonly executableNetMicros: bigint
}

/**
 * Exact BigInt executable net dollars after crossing observed spread, scaled by
 * immediately fillable top-of-book depth (`min(shares, displayedSideShares) / shares`),
 * paired with conservative stop-limit loss at stop. Zero floats, zero tuned parameters.
 */
export const xenonExecutableExpectancy = (input: {
  readonly exitPlan: JevFundedExitPlan | ShortFundedExitPlan
  readonly bidMicros: bigint
  readonly askMicros: bigint
  readonly displayedSideShares: bigint
}): XenonExecutableExpectancy | null => {
  const shares = BigInt(input.exitPlan.maximumQuantityAtoms) / quantityScale
  if (shares <= 0n) return null
  let stopLossMicros: bigint
  let targetNetMicros: bigint
  if ('collateralMicros' in input.exitPlan) {
    stopLossMicros = -BigInt(input.exitPlan.estimatedStopPnlMicros)
    targetNetMicros = BigInt(input.exitPlan.estimatedTargetPnlMicros)
  } else {
    const acquisitionCostMicros = BigInt(input.exitPlan.acquisitionCostMicros)
    stopLossMicros = acquisitionCostMicros - BigInt(input.exitPlan.estimatedStopNetMicros)
    targetNetMicros = BigInt(input.exitPlan.estimatedTargetNetMicros) - acquisitionCostMicros
  }
  if (stopLossMicros <= 0n || targetNetMicros <= 0n) return null
  const spreadPerShareMicros = input.askMicros > input.bidMicros ? input.askMicros - input.bidMicros : 0n
  const crossingSpreadMicros = shares * spreadPerShareMicros
  const netAfterSpreadMicros = targetNetMicros > crossingSpreadMicros ? targetNetMicros - crossingSpreadMicros : 0n
  const clampedDisplayed = input.displayedSideShares > 0n ? input.displayedSideShares : 0n
  const fillableShares = shares < clampedDisplayed ? shares : clampedDisplayed
  const executableNetMicros = (netAfterSpreadMicros * fillableShares) / shares
  return {
    shares,
    fillableShares,
    stopLossMicros,
    targetNetMicros,
    crossingSpreadMicros,
    executableNetMicros,
  }
}

export const aggregateXenonExecutableExpectancy = (
  legs: readonly XenonExecutableExpectancy[],
): XenonExecutableExpectancy | null => {
  if (legs.length === 0) return null
  let shares = 0n
  let fillableShares = 0n
  let stopLossMicros = 0n
  let targetNetMicros = 0n
  let crossingSpreadMicros = 0n
  let executableNetMicros = 0n
  for (const leg of legs) {
    shares += leg.shares
    fillableShares += leg.fillableShares
    stopLossMicros += leg.stopLossMicros
    targetNetMicros += leg.targetNetMicros
    crossingSpreadMicros += leg.crossingSpreadMicros
    executableNetMicros += leg.executableNetMicros
  }
  if (stopLossMicros <= 0n) return null
  return {
    shares,
    fillableShares,
    stopLossMicros,
    targetNetMicros,
    crossingSpreadMicros,
    executableNetMicros,
  }
}

/**
 * Exact cross-multiplied comparison of executable net dollars per unit stop loss
 * (`executableNet / stopLoss`), breaking exact ratio ties by `executableNetMicros`.
 */
export const compareXenonExecutableExpectancy = (
  left: XenonExecutableExpectancy,
  right: XenonExecutableExpectancy,
): number => {
  const leftCross = left.executableNetMicros * right.stopLossMicros
  const rightCross = right.executableNetMicros * left.stopLossMicros
  if (leftCross !== rightCross) return leftCross > rightCross ? 1 : -1
  if (left.executableNetMicros !== right.executableNetMicros) {
    return left.executableNetMicros > right.executableNetMicros ? 1 : -1
  }
  return 0
}
