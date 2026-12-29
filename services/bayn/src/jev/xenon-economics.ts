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
