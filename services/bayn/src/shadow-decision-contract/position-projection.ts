import { compareCodePoint } from '../compare'
import type { Position } from '../execution/contracts'
import { ceilDivNonNegative } from '../fixed-point'
import { quantityScale } from '../quantity'
import {
  quoteBoundTargetPlannerInputSchemaVersion,
  type PlannedTargetQuantity,
  type TargetPlanResultSchema,
  type TargetPlannerInput,
} from '../target-planner/index'

export { quantityScale }

export const absoluteMicros = (value: bigint): bigint => (value < 0n ? -value : value)

const dividePositionMicrosAwayFromZero = (numerator: bigint): bigint => {
  const magnitude = absoluteMicros(numerator)
  const rounded = ceilDivNonNegative(magnitude, quantityScale)
  return numerator < 0n ? -rounded : rounded
}

const comparePositionSymbols = (left: Position, right: Position): number => compareCodePoint(left.symbol, right.symbol)

const revaluePosition = (position: Position, referencePriceMicros: string): Position => {
  const quantity = BigInt(position.quantityAtoms)
  const referencePrice = BigInt(referencePriceMicros)
  const averageEntryPrice = BigInt(position.averageEntryPriceMicros)
  return {
    ...position,
    marketPriceMicros: referencePriceMicros,
    marketValueMicros: dividePositionMicrosAwayFromZero(quantity * referencePrice).toString(),
    unrealizedPnlMicros: dividePositionMicrosAwayFromZero(quantity * (referencePrice - averageEntryPrice)).toString(),
  }
}

const projectTargetPosition = (
  positions: readonly Position[],
  target: PlannedTargetQuantity,
  accountId: string,
  observedAt: string,
): readonly Position[] => {
  const retained = positions.filter((position) => position.symbol !== target.symbol)
  const quantity = BigInt(target.targetQuantityAtoms)
  if (quantity === 0n) return retained

  const previous = positions.find((position) => position.symbol === target.symbol)
  const referencePrice = BigInt(target.referencePriceMicros)
  const averageEntryPrice = BigInt(previous?.averageEntryPriceMicros ?? target.referencePriceMicros)
  const projected: Position = {
    schemaVersion: 'bayn.position.v2',
    costBasisMicros: dividePositionMicrosAwayFromZero(quantity * averageEntryPrice).toString(),
    accountId: previous?.accountId ?? accountId,
    symbol: target.symbol,
    quantityAtoms: target.targetQuantityAtoms,
    averageEntryPriceMicros: averageEntryPrice.toString(),
    marketPriceMicros: target.referencePriceMicros,
    marketValueMicros: dividePositionMicrosAwayFromZero(quantity * referencePrice).toString(),
    unrealizedPnlMicros: dividePositionMicrosAwayFromZero(quantity * (referencePrice - averageEntryPrice)).toString(),
    observedAt: previous?.observedAt ?? observedAt,
  }
  return [...retained, projected].sort(comparePositionSymbols)
}

export const reconstructProposedPositionSequence = (
  input: TargetPlannerInput,
  targetPlan: typeof TargetPlanResultSchema.Type,
): readonly (readonly Position[])[] | undefined => {
  const preserveUnselectedMarks =
    input.schemaVersion === quoteBoundTargetPlannerInputSchemaVersion &&
    input.executionTerms.executionPurpose !== undefined
  const initial: Position[] = []
  for (const position of input.brokerState.positions) {
    const referencePrice = input.referencePrices.priceMicros[position.symbol]
    if (referencePrice === undefined && !preserveUnselectedMarks) return undefined
    initial.push(referencePrice === undefined ? position : revaluePosition(position, referencePrice))
  }

  const targetsBySymbol = new Map(targetPlan.targets.map((target) => [target.symbol, target]))
  const sequence: (readonly Position[])[] = []
  let projected: readonly Position[] = initial.sort(comparePositionSymbols)
  for (const intent of targetPlan.intentTargets) {
    sequence.push(projected)
    const target = targetsBySymbol.get(intent.symbol)
    if (target === undefined) return undefined
    projected = projectTargetPosition(projected, target, input.accountId, input.brokerState.positionsObservedAt)
  }
  return sequence
}
