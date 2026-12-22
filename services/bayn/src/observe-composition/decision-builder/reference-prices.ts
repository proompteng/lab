import { Result, Schema } from 'effect'

import { quantizeInstrumentPriceMicros } from '../../broker/alpaca-price'
import { compareCodePoint } from '../../compare'
import type { AutonomousCycle } from '../../cycle/model'
import { IntradaySnapshotPurpose } from '../../market-data/intraday/model'
import type { MarketHours } from '../../market-hours'
import type { ReconciliationPassResult } from '../../reconciler'
import { strictParseOptions } from '../../schemas'
import {
  ExecutionMarketDataBindingSchema,
  reconciledPositionLiquidationBindingSchemaVersion,
  type ExecutionMarketDataBinding,
} from '../../shadow-decision-contract'
import {
  ExecutionReferencePricesSchema,
  intradaySnapshotReferencePricesSchemaVersion,
  reconciledPositionReferencePricesSchemaVersion,
  type ExecutionReferencePrices,
  type IntradaySnapshotReferencePrices,
  type TargetPlannerInput,
} from '../../target-planner/index'
import {
  compositionFailure,
  hashObserveMaterial,
  type CompiledObserveStrategyDecision,
  type ObserveDecisionCompositionFailure,
} from './contracts'

export interface IntradayQuotePriceMaps {
  readonly priceMicros: Readonly<Record<string, string>>
  readonly bidPriceMicros: Readonly<Record<string, string>>
  readonly askPriceMicros: Readonly<Record<string, string>>
}

const decodeExecutionMarketDataBinding = Schema.decodeUnknownResult(
  ExecutionMarketDataBindingSchema,
  strictParseOptions,
)
const decodeExecutionReferencePrices = Schema.decodeUnknownResult(ExecutionReferencePricesSchema, strictParseOptions)

export const intradayReferencePrices = (
  signalDate: TargetPlannerInput['signalDate'],
  binding: NonNullable<CompiledObserveStrategyDecision['executionMarketData']>,
  prices: IntradayQuotePriceMaps,
): Result.Result<IntradaySnapshotReferencePrices, ObserveDecisionCompositionFailure> => {
  const material = {
    schemaVersion: intradaySnapshotReferencePricesSchemaVersion,
    signalDate,
    observedAt: binding.observedAt,
    snapshotId: binding.snapshotId,
    snapshotContentHash: binding.contentHash,
    priceReference: 'verified-adverse-quote-boundary' as const,
    priceMicros: prices.priceMicros,
    bidPriceMicros: prices.bidPriceMicros,
    askPriceMicros: prices.askPriceMicros,
  }
  return Result.map(
    hashObserveMaterial('reference-prices', 'Intraday snapshot reference prices are not canonicalizable', material),
    (contentHash) => ({ ...material, contentHash }),
  )
}

export const reconciledPositionLiquidationBinding = (
  cycle: AutonomousCycle,
  calendar: MarketHours,
  brokerState: ReconciliationPassResult['brokerState'],
  symbols: readonly string[],
): Result.Result<ExecutionMarketDataBinding, ObserveDecisionCompositionFailure> => {
  const selectedSymbols = new Set(symbols)
  const positions = brokerState.positions
    .filter(({ symbol, quantityAtoms }) => selectedSymbols.has(symbol) && BigInt(quantityAtoms) !== 0n)
    .toSorted((left, right) => compareCodePoint(left.symbol, right.symbol))
    .map(({ symbol, quantityAtoms, marketPriceMicros, observedAt }) => ({
      symbol,
      quantityAtoms,
      marketPriceMicros,
      observedAt,
    }))
  const material = {
    schemaVersion: reconciledPositionLiquidationBindingSchemaVersion,
    purpose: IntradaySnapshotPurpose.Liquidation,
    source: 'alpaca-v2-positions' as const,
    sessionDate: cycle.identity.executionSessionDate,
    calendar,
    observedAt: brokerState.positionsObservedAt,
    symbols: positions.map(({ symbol }) => symbol),
    positionsObservedAt: brokerState.positionsObservedAt,
    reconciliationId: brokerState.reconciliation.reconciliationId,
    reconciliationHash: brokerState.reconciliation.contentHash,
    positions,
  }
  return Result.flatMap(
    hashObserveMaterial(
      'liquidation-binding',
      'Reconciled broker positions are not canonicalizable as liquidation evidence',
      material,
    ),
    (contentHash) =>
      Result.flatMap(
        hashObserveMaterial(
          'liquidation-binding',
          'Reconciled broker position liquidation identity is not canonicalizable',
          { ...material, contentHash },
        ),
        (snapshotId) =>
          Result.mapError(decodeExecutionMarketDataBinding({ ...material, contentHash, snapshotId }), (cause) =>
            compositionFailure(
              'liquidation-binding',
              'Reconciled broker positions cannot form a liquidation binding',
              cause,
            ),
          ),
      ),
  )
}

export const reconciledPositionReferencePrices = (
  signalDate: TargetPlannerInput['signalDate'],
  binding: ExecutionMarketDataBinding,
): Result.Result<ExecutionReferencePrices, ObserveDecisionCompositionFailure> => {
  if (binding.schemaVersion !== reconciledPositionLiquidationBindingSchemaVersion) {
    return Result.fail(
      compositionFailure('reference-prices', 'Liquidation reference prices require reconciled broker positions'),
    )
  }
  const priceMicros = Object.fromEntries(
    binding.positions.map(({ symbol, quantityAtoms, marketPriceMicros }) => [
      symbol,
      quantizeInstrumentPriceMicros(
        symbol,
        BigInt(marketPriceMicros),
        BigInt(quantityAtoms) < 0n ? 'UP' : 'DOWN',
      ).toString(),
    ]),
  )
  const material = {
    schemaVersion: reconciledPositionReferencePricesSchemaVersion,
    signalDate,
    observedAt: binding.observedAt,
    snapshotId: binding.snapshotId,
    snapshotContentHash: binding.contentHash,
    priceReference: 'reconciled-broker-position-mark' as const,
    priceMicros,
    bidPriceMicros: priceMicros,
    askPriceMicros: priceMicros,
  }
  return Result.flatMap(
    hashObserveMaterial('reference-prices', 'Reconciled position reference prices are not canonicalizable', material),
    (contentHash) =>
      Result.mapError(decodeExecutionReferencePrices({ ...material, contentHash }), (cause) =>
        compositionFailure('reference-prices', 'Reconciled position reference prices are invalid', cause),
      ),
  )
}
