import { Result, pipe } from 'effect'

import { OrderSide, OrderType } from '../execution/contracts'
import { canonicalHashV1Result } from '../hash'
import {
  TargetPlanReason,
  TargetPlanStatus,
  canonicalizePlannerOutputFailure,
  referenceTargetPlanSchemaVersion,
  shortTargetCollateralMicros,
  type BlockedTargetPlanReason,
  type PlannedTargetQuantity,
  type ReferenceTargetIntent,
  type TargetPlanExecutionTerms,
  type TargetPlannerFailure,
  type TargetPlannerInput,
} from './model'
import {
  compareText,
  derivePlannedTargetFacts,
  referenceNotional,
  selectTargetPlannerPreflightReason,
  type PlannedTargetFact,
  type TargetPlannerFacts,
} from './facts'
import {
  decodeTargetPlanResult,
  type BlockedOutputMaterial,
  type OutputMaterial,
  type TargetPlanResult,
} from './result'

const targetPlanExecutionTerms = (input: TargetPlannerInput): { readonly executionTerms: TargetPlanExecutionTerms } => {
  const {
    executionPurpose,
    orderType,
    timeInForce,
    priceReference,
    snapshotId,
    snapshotContentHash,
    equityShortEntries,
  } = input.executionTerms
  return {
    executionTerms: {
      ...(executionPurpose === undefined ? {} : { executionPurpose }),
      ...(equityShortEntries === undefined ? {} : { equityShortEntries }),
      orderType,
      timeInForce,
      priceReference,
      snapshotId,
      snapshotContentHash,
    },
  }
}

const blocked = (
  input: TargetPlannerInput,
  inputHash: string,
  reason: BlockedTargetPlanReason,
  availableBuyingPowerMicros: string,
  targets: readonly PlannedTargetQuantity[] = [],
  requiredReferenceBuyNotionalMicros = '0',
): BlockedOutputMaterial => ({
  schemaVersion: referenceTargetPlanSchemaVersion,
  inputHash,
  ...targetPlanExecutionTerms(input),
  status: TargetPlanStatus.Blocked,
  reason,
  targets,
  intentTargets: [],
  requiredReferenceBuyNotionalMicros,
  ...(shortTargetCollateralMicros(targets) === 0n
    ? {}
    : { requiredShortCollateralMicros: shortTargetCollateralMicros(targets).toString() }),
  availableBuyingPowerMicros,
  residualBuyingPowerMicros: availableBuyingPowerMicros,
})

const makeReferenceTargetIntents = (
  input: TargetPlannerInput,
  targetFacts: readonly PlannedTargetFact[],
): readonly ReferenceTargetIntent[] => {
  const executionTerms = input.executionTerms
  return targetFacts
    .flatMap(({ target, delta }): readonly ReferenceTargetIntent[] =>
      delta === 0n
        ? []
        : [
            {
              strategyName: input.strategyName,
              cycleId: input.cycleId,
              decisionHash: input.decisionHash,
              policyHash: input.policyHash,
              accountId: input.accountId,
              symbol: target.symbol,
              side: delta > 0n ? OrderSide.Buy : OrderSide.Sell,
              orderType: OrderType.Limit,
              timeInForce: executionTerms.timeInForce,
              quantityAtoms: (delta < 0n ? -delta : delta).toString(),
              createdAt: input.observedAt,
            },
          ],
    )
    .sort((left, right) => {
      if (left.side !== right.side) return left.side === OrderSide.Sell ? -1 : 1
      return compareText(left.symbol, right.symbol)
    })
}

const selectTargetNotionalBlock = (
  facts: TargetPlannerFacts,
  targets: readonly PlannedTargetQuantity[],
  requiredReferenceBuyNotionals: readonly bigint[],
): BlockedOutputMaterial | undefined => {
  const requiredBuyingPower = requiredReferenceBuyNotionals.reduce((total, value) => total + value, 0n)
  const availableBuyingPowerMicros = facts.input.brokerState.account.buyingPowerMicros
  if (requiredReferenceBuyNotionals.some((notional) => notional < facts.minimumBuyNotional)) {
    return blocked(
      facts.input,
      facts.inputHash,
      TargetPlanReason.BelowMinimumBuyNotional,
      availableBuyingPowerMicros,
      targets,
      requiredBuyingPower.toString(),
    )
  }
  const requiredCollateral = shortTargetCollateralMicros(targets)
  return requiredBuyingPower + requiredCollateral > 0n &&
    requiredBuyingPower + requiredCollateral > facts.availableBuyingPower
    ? blocked(
        facts.input,
        facts.inputHash,
        TargetPlanReason.InsufficientBuyingPower,
        availableBuyingPowerMicros,
        targets,
        requiredBuyingPower.toString(),
      )
    : undefined
}

const selectSellLiquidityBlock = (
  facts: TargetPlannerFacts,
  targetFacts: readonly PlannedTargetFact[],
): BlockedOutputMaterial | undefined => {
  const exceedsBound = targetFacts.some(({ delta, target }) => {
    if (delta >= 0n) return false
    const maximumSellQuantity = facts.maximumSellQuantities.get(target.symbol)
    return maximumSellQuantity === undefined || -delta > maximumSellQuantity
  })
  return exceedsBound
    ? blocked(
        facts.input,
        facts.inputHash,
        TargetPlanReason.InsufficientSellLiquidity,
        facts.input.brokerState.account.buyingPowerMicros,
      )
    : undefined
}

const selectBuyLiquidityBlock = (
  facts: TargetPlannerFacts,
  targetFacts: readonly PlannedTargetFact[],
): BlockedOutputMaterial | undefined =>
  targetFacts.some(({ blockedReason }) => blockedReason === TargetPlanReason.InsufficientBuyLiquidity)
    ? blocked(
        facts.input,
        facts.inputHash,
        TargetPlanReason.InsufficientBuyLiquidity,
        facts.input.brokerState.account.buyingPowerMicros,
        targetFacts.map(({ target }) => target),
      )
    : undefined

export const assembleExecutableTargetPlan = (
  facts: TargetPlannerFacts,
  targetFacts: readonly PlannedTargetFact[],
): OutputMaterial => {
  const buyLiquidityBlock = selectBuyLiquidityBlock(facts, targetFacts)
  if (buyLiquidityBlock !== undefined) return buyLiquidityBlock
  const sellLiquidityBlock = selectSellLiquidityBlock(facts, targetFacts)
  if (sellLiquidityBlock !== undefined) return sellLiquidityBlock
  const targets = targetFacts.map((fact) => fact.target)
  const intents = makeReferenceTargetIntents(facts.input, targetFacts)
  const requiredReferenceBuyNotionals = targetFacts
    .filter(
      (fact) =>
        fact.delta > 0n &&
        !(
          BigInt(fact.target.currentQuantityAtoms) < 0n &&
          BigInt(fact.target.targetQuantityAtoms) === 0n &&
          fact.delta === -BigInt(fact.target.currentQuantityAtoms)
        ),
    )
    .map((fact) => referenceNotional(fact.delta, fact.referencePrice))
  const requiredBuyingPower = requiredReferenceBuyNotionals.reduce((total, value) => total + value, 0n)
  const requiredCollateral = shortTargetCollateralMicros(targets)
  const notionalBlock = selectTargetNotionalBlock(facts, targets, requiredReferenceBuyNotionals)
  if (notionalBlock !== undefined) return notionalBlock
  const common = {
    schemaVersion: referenceTargetPlanSchemaVersion,
    inputHash: facts.inputHash,
    ...targetPlanExecutionTerms(facts.input),
    targets,
    requiredReferenceBuyNotionalMicros: requiredBuyingPower.toString(),
    ...(requiredCollateral === 0n ? {} : { requiredShortCollateralMicros: requiredCollateral.toString() }),
    availableBuyingPowerMicros: facts.input.brokerState.account.buyingPowerMicros,
    residualBuyingPowerMicros: (facts.availableBuyingPower - requiredBuyingPower - requiredCollateral).toString(),
  } as const
  return intents.length === 0
    ? {
        ...common,
        status: TargetPlanStatus.NoTrade,
        reason: TargetPlanReason.TargetsSatisfied,
        intentTargets: [],
      }
    : {
        ...common,
        status: TargetPlanStatus.Planned,
        reason: null,
        intentTargets: intents,
      }
}

export const preflightTargetPlan = (facts: TargetPlannerFacts): BlockedOutputMaterial | undefined => {
  const reason = selectTargetPlannerPreflightReason(facts)
  return reason === undefined
    ? undefined
    : blocked(facts.input, facts.inputHash, reason, facts.input.brokerState.account.buyingPowerMicros)
}

export const computeTargetPlan = (facts: TargetPlannerFacts): Result.Result<OutputMaterial, TargetPlannerFailure> => {
  const block = preflightTargetPlan(facts)
  return block === undefined
    ? Result.map(derivePlannedTargetFacts(facts), (targetFacts) => assembleExecutableTargetPlan(facts, targetFacts))
    : Result.succeed(block)
}

export const finalizeTargetPlan = (material: OutputMaterial): Result.Result<TargetPlanResult, TargetPlannerFailure> =>
  Result.flatMap(
    pipe(
      canonicalHashV1Result(material),
      Result.mapError((cause) =>
        canonicalizePlannerOutputFailure({
          reason: 'hash',
          message: 'target-plan output material is not canonicalizable',
          facts: { inputHash: material.inputHash, status: material.status },
          cause,
        }),
      ),
    ),
    (outputHash) => decodeTargetPlanResult({ ...material, outputHash }),
  )
