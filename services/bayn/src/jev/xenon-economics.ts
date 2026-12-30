import { Result } from 'effect'

import { cryptoMaximumTakerFeeBps } from '../broker/crypto-fees'
import { quantityScale } from '../quantity'
import { calculateSessionFees } from '../strategy/execution-model/fees'
import { jevExitLimitValue } from './liquidation-economics'
import type { JevProtocolMaterial } from './protocol'
import { shortCoverCostMicros } from './short-entry'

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
