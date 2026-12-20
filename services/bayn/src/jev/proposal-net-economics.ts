import { Result } from 'effect'

import { quantizeInstrumentPriceMicros } from '../broker/alpaca-price'
import { cryptoMaximumTakerFeeBps, cryptoTakerFeeBps } from '../broker/crypto-fees'
import { instrumentMarket, MarketKind } from '../instruments'
import { quantityScale } from '../quantity'
import { calculateSessionFees } from '../strategy/execution-model/fees'
import { JevContractError } from './contract'
import { jevExitLimitValue } from './liquidation-economics'
import type { JevProtocolMaterial } from './protocol'
import { shortCoverCostMicros } from './short-entry'
import { rewardRiskStopLimitSlippageBps } from './v47-equity-policy'

export interface EquityNetEconomicsAtQuantity {
  readonly modeledGainMicros: bigint
  readonly modeledLossMicros: bigint
  readonly rewardRiskModeledLossMicros: bigint
  readonly referencePriceMicros: bigint
  readonly stopDistanceMicros: bigint
  readonly targetDistanceMicros: bigint
}

/**
 * Re-evaluates exact fee-inclusive equity net reward and loss at an executable/capped share count.
 * Used before ranking (when concurrent headroom shrinks a proposal) and at compile time (when
 * displayed bid depth or pricing drift truncates share count) so cent-rounded regulatory fees
 * cannot turn an admitted target into a zero or negative net-reward trade.
 */
export const evaluateEquityNetEconomicsAtQuantity = (input: {
  readonly protocol: JevProtocolMaterial
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly feeAt: string
  readonly entryLimitMicros: bigint
  readonly stopPriceMicros: bigint
  readonly stopLimitPriceMicros: bigint
  readonly profitLimitPriceMicros: bigint
  readonly quantityAtoms: bigint
}): Result.Result<EquityNetEconomicsAtQuantity | null, JevContractError> =>
  Result.gen(function* () {
    const {
      protocol,
      symbol,
      side,
      feeAt,
      entryLimitMicros,
      stopPriceMicros,
      stopLimitPriceMicros,
      profitLimitPriceMicros,
      quantityAtoms,
    } = input
    if (instrumentMarket(symbol) !== MarketKind.Equity) return null
    if (
      quantityAtoms <= 0n ||
      entryLimitMicros <= 0n ||
      stopPriceMicros <= 0n ||
      stopLimitPriceMicros <= 0n ||
      profitLimitPriceMicros <= 0n
    ) {
      return null
    }
    const rrSlippageBps = rewardRiskStopLimitSlippageBps(protocol)
    const notionalMicros = (entryLimitMicros * quantityAtoms + quantityScale - 1n) / quantityScale
    if (side === 'LONG') {
      if (
        stopLimitPriceMicros > stopPriceMicros ||
        stopPriceMicros >= entryLimitMicros ||
        profitLimitPriceMicros <= entryLimitMicros
      ) {
        return null
      }
      const entryFees = yield* calculateSessionFees(
        [{ symbol, side: 'buy', quantityAtoms, notionalMicros }],
        protocol.executionModel,
        1_000_000n,
        cryptoTakerFeeBps(null),
        feeAt,
      )
      const acquisitionCostMicros = notionalMicros + entryFees.cashMicros
      const stopValue = yield* jevExitLimitValue({
        protocol,
        feeAt,
        symbol,
        quantityAtoms,
        limitPriceMicros: stopLimitPriceMicros,
      })
      const rrStopLimit = quantizeInstrumentPriceMicros(
        symbol,
        (stopPriceMicros * BigInt(10_000 - rrSlippageBps) + 9_999n) / 10_000n,
        'UP',
      )
      if (rrStopLimit <= 0n || rrStopLimit > stopPriceMicros) return null
      const rrStopValue =
        rrStopLimit === stopLimitPriceMicros
          ? stopValue
          : yield* jevExitLimitValue({
              protocol,
              feeAt,
              symbol,
              quantityAtoms,
              limitPriceMicros: rrStopLimit,
            })
      const targetValue = yield* jevExitLimitValue({
        protocol,
        feeAt,
        symbol,
        quantityAtoms,
        limitPriceMicros: profitLimitPriceMicros,
      })
      if (stopValue.conservativeNetMicros <= 0n || rrStopValue.conservativeNetMicros <= 0n) return null
      return {
        modeledGainMicros: targetValue.conservativeNetMicros - acquisitionCostMicros,
        modeledLossMicros: acquisitionCostMicros - stopValue.conservativeNetMicros,
        rewardRiskModeledLossMicros: acquisitionCostMicros - rrStopValue.conservativeNetMicros,
        referencePriceMicros: entryLimitMicros,
        stopDistanceMicros: entryLimitMicros - stopPriceMicros,
        targetDistanceMicros: profitLimitPriceMicros - entryLimitMicros,
      }
    }

    if (
      profitLimitPriceMicros >= entryLimitMicros ||
      stopPriceMicros <= entryLimitMicros ||
      stopLimitPriceMicros < stopPriceMicros
    ) {
      return null
    }
    const entryFees = yield* calculateSessionFees(
      [{ symbol, side: 'sell', quantityAtoms, notionalMicros }],
      protocol.executionModel,
      1_000_000n,
      cryptoMaximumTakerFeeBps,
      feeAt,
    )
    const proceeds = notionalMicros - entryFees.cashMicros
    if (proceeds <= 0n) return null
    const rrStopLimit = quantizeInstrumentPriceMicros(
      symbol,
      (stopPriceMicros * BigInt(10_000 + rrSlippageBps)) / 10_000n,
      'DOWN',
    )
    if (rrStopLimit < stopPriceMicros) return null
    const stopCover = yield* shortCoverCostMicros({
      protocol,
      symbol,
      feeAt,
      quantityAtoms,
      priceMicros: stopLimitPriceMicros,
    })
    const rrStopCover =
      rrStopLimit === stopLimitPriceMicros
        ? stopCover
        : yield* shortCoverCostMicros({
            protocol,
            symbol,
            feeAt,
            quantityAtoms,
            priceMicros: rrStopLimit,
          })
    const targetCover = yield* shortCoverCostMicros({
      protocol,
      symbol,
      feeAt,
      quantityAtoms,
      priceMicros: profitLimitPriceMicros,
    })
    return {
      modeledGainMicros: proceeds - targetCover,
      modeledLossMicros: stopCover - proceeds,
      rewardRiskModeledLossMicros: rrStopCover - proceeds,
      referencePriceMicros: entryLimitMicros,
      stopDistanceMicros: stopPriceMicros - entryLimitMicros,
      targetDistanceMicros: entryLimitMicros - profitLimitPriceMicros,
    }
  }).pipe(
    Result.mapError((cause) =>
      cause instanceof JevContractError
        ? cause
        : new JevContractError({ message: 'Equity net economics could not be evaluated at quantity', cause }),
    ),
  )
