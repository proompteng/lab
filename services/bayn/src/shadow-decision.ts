import { isDeepStrictEqual, types } from 'node:util'
import { isProtectedEntryTarget } from './strategy/runtime-decision'
import { entryBracketProtection } from './execution/position-protection'
import { regularEquitySessionCloseAt } from './market-hours'
import { intentPlanSchemaVersion } from './execution/contracts'
import { canonicalHashV1Result, canonicalJsonEqualV1 } from './hash'
import { instrumentMarket } from './instruments'
import { cashSpotLimitTimeInForce } from './execution/order-terms'

import { makeBoundExecutionCalendar } from './cycle/construction'
import {
  jevEntryQuoteMaximumAgeMs,
  jevPlanningTargetWeights,
  verifiedJevEntryTargetHash,
  type JevEntryTarget,
} from './jev/decision'
import {
  executionCycleDecisionSchemaVersion,
  observeShadowDecisionSchemaVersion,
  isSnapshotExecutionMarketDataBinding,
} from './shadow-decision-contract'
import { Data, Effect, Result, Schema } from 'effect'

import { AutonomousCycleSchema, CycleState, type AutonomousCycle } from './cycle/model'
import {
  IntentPlanSchema,
  makeReferenceIntentResult,
  makeExecutionIntentFromDecodedPlan,
  type IntentPlan,
} from './execution/intents/domain'
import type { ExecutionSessionBinding } from './execution-session'
import { withObservedStage } from './telemetry'
import {
  isOwnedExecutionMarketDataBinding,
  PersistedIntradaySnapshotRowsSchema,
  verifiedExecutionMarketDataRowsSnapshot,
} from './shadow-decision-contract/market-data-binding'
import {
  PersistedExecutionMarketDataRowsSchema,
  strategyDecisionBrokerState,
  type PersistedCloseCorroborationSnapshot,
  type PersistedExecutionMarketDataRows,
} from './shadow-decision-contract/types'
import type { PersistedIntradaySnapshotRows } from './market-data/intraday/verification'
import { IntradaySnapshotPurpose } from './market-data/intraday/model'
import {
  Authority,
  OrderSide,
  OrderType,
  RiskOutcome,
  type Intent,
  type Position,
  type ReferenceIntent,
} from './execution/contracts'
import { legacyExecutionAuthorityToken } from './execution/legacy-wire'
import {
  decodeAndInternFrozenOrders,
  internVerifiedFrozenOrders,
  isVerifiedFrozenOrderArray,
  reconciledStateHash,
  verifyOrdersBookCoherent,
} from './reconciliation/broker-model'
import { evaluate, isAuthorityNotGrantedReason, PolicySchema, StateSchema, type Policy, type State } from './risk'
import {
  ExecutionMarketDataBindingSchema,
  makeExecutionDecisionDocument,
  makeObserveShadowDecisionDocument,
  reconciledPositionLiquidationBindingSchemaVersion,
  replaceVerifiedExitTargetOrders,
  verifiedJevExitTargetHash,
  verifyJevExitTargetOnce,
  verifyOwnedJevExitTarget,
  type DecisionValidationPolicyOptions,
  type DeltaRiskEvaluation,
  type ExecutionMarketDataBinding,
  type ObserveShadowDecisionDocument,
  type ExecutionDecisionDocument,
} from './shadow-decision-contract'
import { incumbentXenonPolicyDescriptor } from './jev/setups/incumbent-policy'
import type { JevExitTarget } from './jev/exit'
import { hasOnlyInternalNonEnumerableDataSymbols } from './internal-brand'
import type { Order } from './execution/contracts'
import {
  RuntimeStrategyDecisionSchema,
  isFlatExecutionTarget,
  makeRuntimeStrategyDecisionSchema,
  runtimeDecisionMatchesStrategy,
  type RuntimeStrategyDecision,
} from './strategy/runtime-decision'
import {
  TargetPlannerInputSchema,
  TargetPlanResultSchema,
  TargetPlanStatus,
  quoteBoundTargetPlannerInputSchemaVersion,
  type PlannedTargetQuantity,
  type TargetPlannerInput,
  type TargetPlanResult,
} from './target-planner/index'
import {
  PositiveMicrosSchema,
  Sha256Schema,
  StrictNonEmptyStringSchema,
  UtcInstantSchema,
  strictParseOptions,
} from './schemas'
import { compareCodePoint } from './compare'

export interface ShadowSnapshotBinding {
  readonly snapshotId: string
  readonly contentHash: string
  readonly finalizedAt: string
}

export interface ShadowDeltaRiskInput {
  readonly symbol: string
  readonly notionalLimitMicros: string
  readonly limitPriceMicros: string
  readonly state: State
}

export interface ObserveShadowDecisionInput {
  readonly cycle: AutonomousCycle
  readonly snapshot: ShadowSnapshotBinding
  readonly compiledDecision: RuntimeStrategyDecision
  readonly decisionMarketDataRows?: PersistedIntradaySnapshotRows
  readonly executionMarketDataRows?: PersistedExecutionMarketDataRows
  readonly decisionMarketData?: ExecutionMarketDataBinding
  readonly executionMarketData?: ExecutionMarketDataBinding
  readonly plannerInput: TargetPlannerInput
  readonly targetPlan: TargetPlanResult
  readonly policy: Policy
  readonly riskInputs: readonly ShadowDeltaRiskInput[]
  readonly submissionCutoffAt?: string
}

export interface ExecutionDecisionInput extends ObserveShadowDecisionInput {
  readonly authorityGenerationHash: string
  readonly riskContext: NonNullable<ExecutionDecisionDocument['bindings']['riskContext']>
  readonly closeCorroborationSnapshot?: PersistedCloseCorroborationSnapshot
  readonly entryLimitSlippageBps?: number
  readonly entryLimitSlippageBpsBySymbol?: Readonly<Record<string, number>>
  readonly closeLimitSlippageBps?: number
  /** The immutable signal/session binding retained for restart-safe close construction. */
  readonly executionSession: ExecutionSessionBinding
  /** A close-only plan uses the activation lease as its submission boundary. */
  readonly submissionCutoffAt?: string
  /** Residual close plans bind their intents to the preceding close-plan content hash. */
  readonly replanGenerationHash?: string
}

export class ShadowDecisionError extends Data.TaggedError('ShadowDecisionError')<{
  readonly failure: 'binding' | 'contract' | 'risk'
  readonly message: string
  readonly cause?: unknown
}> {}

const error = (failure: ShadowDecisionError['failure'], message: string, cause?: unknown): ShadowDecisionError =>
  new ShadowDecisionError({ failure, message, cause })

const ShadowSnapshotBindingSchema = Schema.Struct({
  snapshotId: Sha256Schema,
  contentHash: Sha256Schema,
  finalizedAt: UtcInstantSchema,
})

const ShadowDeltaRiskInputSchema = Schema.Struct({
  symbol: StrictNonEmptyStringSchema,
  notionalLimitMicros: PositiveMicrosSchema,
  limitPriceMicros: PositiveMicrosSchema,
  state: StateSchema,
})

const ObserveShadowDecisionInputSchema = Schema.Struct({
  cycle: AutonomousCycleSchema,
  snapshot: ShadowSnapshotBindingSchema,
  compiledDecision: Schema.Unknown,
  decisionMarketDataRows: Schema.optionalKey(PersistedIntradaySnapshotRowsSchema),
  executionMarketDataRows: Schema.optionalKey(PersistedExecutionMarketDataRowsSchema),
  decisionMarketData: Schema.optionalKey(Schema.Unknown),
  executionMarketData: Schema.optionalKey(Schema.Unknown),
  plannerInput: TargetPlannerInputSchema,
  targetPlan: TargetPlanResultSchema,
  policy: PolicySchema,
  riskInputs: Schema.Array(ShadowDeltaRiskInputSchema),
  submissionCutoffAt: Schema.optional(UtcInstantSchema),
})

const decodeObserveShadowDecisionInputResult = Schema.decodeUnknownResult(
  ObserveShadowDecisionInputSchema,
  strictParseOptions,
)
const decodeRuntimeStrategyDecisionResult = Schema.decodeUnknownResult(
  RuntimeStrategyDecisionSchema,
  strictParseOptions,
)
const decodeExecutionMarketDataBindingResult = Schema.decodeUnknownResult(
  ExecutionMarketDataBindingSchema,
  strictParseOptions,
)
const decodeIntentPlanResult = Schema.decodeUnknownResult(IntentPlanSchema, strictParseOptions)
const decodeCumulativeStateResult = Schema.decodeUnknownResult(StateSchema, strictParseOptions)

const QUANTITY_SCALE = 1_000_000_000n
// Every micros value consumed by the pure reducer is schema-decoded before reaching these arithmetic helpers.
const absolute = (value: bigint): bigint => (value < 0n ? -value : value)
const divideAwayFromZero = (numerator: bigint): bigint => {
  const magnitude = absolute(numerator)
  const rounded = magnitude === 0n ? 0n : (magnitude + QUANTITY_SCALE - 1n) / QUANTITY_SCALE
  return numerator < 0n ? -rounded : rounded
}
const compareSymbols = (left: Position, right: Position): number => {
  if (left.symbol < right.symbol) return -1
  if (left.symbol > right.symbol) return 1
  return 0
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
    costBasisMicros: divideAwayFromZero(quantity * averageEntryPrice).toString(),
    accountId: previous?.accountId ?? accountId,
    symbol: target.symbol,
    quantityAtoms: target.targetQuantityAtoms,
    averageEntryPriceMicros: averageEntryPrice.toString(),
    marketPriceMicros: target.referencePriceMicros,
    marketValueMicros: divideAwayFromZero(quantity * referencePrice).toString(),
    unrealizedPnlMicros: divideAwayFromZero(quantity * (referencePrice - averageEntryPrice)).toString(),
    observedAt: previous?.observedAt ?? observedAt,
  }
  return [...retained, projected].sort(compareSymbols)
}

const revaluePositionAtReferencePrice = (position: Position, referencePriceMicros: string): Position => {
  const quantity = BigInt(position.quantityAtoms)
  const referencePrice = BigInt(referencePriceMicros)
  const averageEntryPrice = BigInt(position.averageEntryPriceMicros)
  return {
    ...position,
    marketPriceMicros: referencePriceMicros,
    marketValueMicros: divideAwayFromZero(quantity * referencePrice).toString(),
    unrealizedPnlMicros: divideAwayFromZero(quantity * (referencePrice - averageEntryPrice)).toString(),
  }
}

const revalueInitialPositions = (
  positions: readonly Position[],
  referencePrices: Readonly<Record<string, string>>,
  preserveReconciledMarksForUnselectedPositions: boolean,
): Result.Result<readonly Position[], ShadowDecisionError> =>
  Result.all(
    positions.map((position) => {
      const referencePrice = referencePrices[position.symbol]
      return referencePrice === undefined
        ? preserveReconciledMarksForUnselectedPositions
          ? Result.succeed(position)
          : Result.fail(error('binding', `held symbol ${position.symbol} has no target-planning reference price`))
        : Result.succeed(revaluePositionAtReferencePrice(position, referencePrice))
    }),
  ).pipe(Result.map((revalued) => revalued.sort(compareSymbols)))

const hashValue = (
  value: unknown,
  failure: ShadowDecisionError['failure'],
  message: string,
): Result.Result<string, ShadowDecisionError> =>
  Result.mapError(canonicalHashV1Result(value), (cause) => error(failure, message, cause))

const isPlainDataRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || types.isProxy(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return false
  if (!hasOnlyInternalNonEnumerableDataSymbols(value)) return false
  const names = Object.getOwnPropertyNames(value)
  for (let index = 0; index < names.length; index++) {
    const desc = Object.getOwnPropertyDescriptor(value, names[index]!)
    if (desc === undefined || desc.enumerable !== true || !('value' in desc)) return false
  }
  return true
}

const decodeObserveShadowDecisionInputFast = (
  inputValue: unknown,
): Result.Result<typeof ObserveShadowDecisionInputSchema.Type, Schema.SchemaError> => {
  if (!isPlainDataRecord(inputValue)) return decodeObserveShadowDecisionInputResult(inputValue)
  const rawPlannerInput = inputValue['plannerInput']
  if (!isPlainDataRecord(rawPlannerInput)) return decodeObserveShadowDecisionInputResult(inputValue)
  const rawBrokerState = rawPlannerInput['brokerState']
  if (!isPlainDataRecord(rawBrokerState)) return decodeObserveShadowDecisionInputResult(inputValue)
  const rawPlannerOrders = rawBrokerState['orders']
  if (!Array.isArray(rawPlannerOrders) || types.isProxy(rawPlannerOrders)) {
    return decodeObserveShadowDecisionInputResult(inputValue)
  }
  const verifiedPlannerOrdersResult =
    rawPlannerOrders.length > 0 ? decodeAndInternFrozenOrders(rawPlannerOrders) : undefined
  if (verifiedPlannerOrdersResult !== undefined && Result.isFailure(verifiedPlannerOrdersResult)) {
    return decodeObserveShadowDecisionInputResult(inputValue)
  }
  const verifiedPlannerOrders: readonly Order[] | undefined =
    verifiedPlannerOrdersResult === undefined ? undefined : verifiedPlannerOrdersResult.success
  const rawRiskInputs = inputValue['riskInputs']
  if (!Array.isArray(rawRiskInputs) || types.isProxy(rawRiskInputs)) {
    return decodeObserveShadowDecisionInputResult(inputValue)
  }
  const restoredRiskOrders: (readonly Order[] | undefined)[] = Array.from({ length: rawRiskInputs.length })
  let strippedAnyRiskOrders = false
  let compactRiskInputs: Record<string, unknown>[] | undefined
  let checkedCoherentOrders: readonly Order[] | undefined
  let checkedCoherentAccountId: string | undefined
  let checkedCoherentObservedAt: string | undefined
  let checkedCoherentTailObservedAt: string | undefined

  for (let index = 0; index < rawRiskInputs.length; index++) {
    const rawRiskInput = rawRiskInputs[index]
    if (!isPlainDataRecord(rawRiskInput)) return decodeObserveShadowDecisionInputResult(inputValue)
    const rawState = rawRiskInput['state']
    if (!isPlainDataRecord(rawState)) return decodeObserveShadowDecisionInputResult(inputValue)
    const rawStateOrders = rawState['orders']
    if (!Array.isArray(rawStateOrders) || types.isProxy(rawStateOrders)) {
      return decodeObserveShadowDecisionInputResult(inputValue)
    }
    if (rawStateOrders.length === 0) continue
    const rawAccount = rawState['account']
    const accountId = isPlainDataRecord(rawAccount) ? rawAccount['accountId'] : undefined
    const ordersObservedAt = rawState['ordersObservedAt']
    if (typeof accountId !== 'string' || typeof ordersObservedAt !== 'string') {
      return decodeObserveShadowDecisionInputResult(inputValue)
    }
    const rawSettledOrderTail = rawState['settledOrderTail']
    let tailLatestObservedAt: string | undefined
    if (rawSettledOrderTail !== undefined) {
      if (
        !isPlainDataRecord(rawSettledOrderTail) ||
        typeof rawSettledOrderTail['latestObservedAt'] !== 'string' ||
        rawSettledOrderTail['latestObservedAt'] !== ordersObservedAt
      ) {
        continue
      }
      tailLatestObservedAt = rawSettledOrderTail['latestObservedAt']
    }
    let verifiedRiskOrders: readonly Order[]
    if (verifiedPlannerOrders !== undefined && rawStateOrders === rawPlannerOrders) {
      verifiedRiskOrders = verifiedPlannerOrders
    } else {
      const decodedRiskOrders = decodeAndInternFrozenOrders(rawStateOrders)
      if (Result.isFailure(decodedRiskOrders)) return decodeObserveShadowDecisionInputResult(inputValue)
      verifiedRiskOrders = decodedRiskOrders.success
    }
    const alreadyChecked =
      verifiedRiskOrders === checkedCoherentOrders &&
      accountId === checkedCoherentAccountId &&
      ordersObservedAt === checkedCoherentObservedAt &&
      tailLatestObservedAt === checkedCoherentTailObservedAt
    if (!alreadyChecked) {
      if (!verifyOrdersBookCoherent(verifiedRiskOrders, accountId, ordersObservedAt, tailLatestObservedAt)) {
        return decodeObserveShadowDecisionInputResult(inputValue)
      }
      checkedCoherentOrders = verifiedRiskOrders
      checkedCoherentAccountId = accountId
      checkedCoherentObservedAt = ordersObservedAt
      checkedCoherentTailObservedAt = tailLatestObservedAt
    }
    restoredRiskOrders[index] = verifiedRiskOrders
    strippedAnyRiskOrders = true
    compactRiskInputs ??= rawRiskInputs.slice() as Record<string, unknown>[]
    compactRiskInputs[index] = {
      ...rawRiskInput,
      state: { ...rawState, orders: [] },
    }
  }
  if (verifiedPlannerOrders === undefined && !strippedAnyRiskOrders) {
    return decodeObserveShadowDecisionInputResult(inputValue)
  }
  const compactInput: Record<string, unknown> = {
    ...inputValue,
    ...(verifiedPlannerOrders === undefined
      ? {}
      : {
          plannerInput: {
            ...rawPlannerInput,
            brokerState: { ...rawBrokerState, orders: [] },
          },
        }),
    ...(compactRiskInputs === undefined ? {} : { riskInputs: compactRiskInputs }),
  }
  const decoded = decodeObserveShadowDecisionInputResult(compactInput)
  if (Result.isFailure(decoded)) return decoded
  const restoredPlannerInput =
    verifiedPlannerOrders === undefined
      ? decoded.success.plannerInput
      : {
          ...decoded.success.plannerInput,
          brokerState: {
            ...decoded.success.plannerInput.brokerState,
            orders: verifiedPlannerOrders,
          },
        }
  const restoredRiskInputs = !strippedAnyRiskOrders
    ? decoded.success.riskInputs
    : decoded.success.riskInputs.map((riskInput, index) => {
        const orders = restoredRiskOrders[index]
        return orders === undefined ? riskInput : { ...riskInput, state: { ...riskInput.state, orders } }
      })
  return Result.succeed({
    ...decoded.success,
    plannerInput: restoredPlannerInput,
    riskInputs: restoredRiskInputs,
  })
}

export type ShadowDecisionValidationOptions = DecisionValidationPolicyOptions

const compiledDecisionOf = (
  input: unknown,
  options?: ShadowDecisionValidationOptions,
): Result.Result<RuntimeStrategyDecision, ShadowDecisionError> => {
  if (verifiedJevEntryTargetHash(input, options) !== undefined) return Result.succeed(input as JevEntryTarget)
  if (verifiedJevExitTargetHash(input, options) !== undefined) return Result.succeed(input as JevExitTarget)
  if (isPlainDataRecord(input) && input['schemaVersion'] === 'bayn.jev-exit-target.v5') {
    const owned = verifyOwnedJevExitTarget(input, options)
    if (owned !== undefined) return Result.succeed(owned.target)
    return Result.mapError(verifyJevExitTargetOnce(input, options), (cause) =>
      error('contract', 'compiled strategy decision is invalid', cause),
    )
  }
  const decodeDecision =
    options?.servingPolicy !== undefined &&
    options.servingPolicy.policyVersionHash !== incumbentXenonPolicyDescriptor.policyVersionHash
      ? Schema.decodeUnknownResult(makeRuntimeStrategyDecisionSchema(options), strictParseOptions)
      : decodeRuntimeStrategyDecisionResult
  return Result.mapError(decodeDecision(input), (cause) =>
    error('contract', 'compiled strategy decision is invalid', cause),
  )
}

const validateBindings = (
  input: ObserveShadowDecisionInput,
  strategyDecisionHash: string,
  policyHash: string,
): Result.Result<void, ShadowDecisionError> => {
  const { cycle, plannerInput, snapshot } = input
  if (cycle.state !== CycleState.Active) {
    return Result.fail(error('binding', 'shadow planning requires an active autonomous cycle'))
  }
  if (cycle.bindings.snapshotId !== undefined && cycle.bindings.snapshotId !== snapshot.snapshotId) {
    return Result.fail(error('binding', 'shadow snapshot must match the immutable cycle snapshot binding'))
  }
  const submissionCutoffAt = input.submissionCutoffAt ?? cycle.window.submissionCutoffAt
  if (
    plannerInput.cycleId !== cycle.identity.cycleId ||
    plannerInput.strategyName !== cycle.identity.strategyName ||
    plannerInput.accountId !== cycle.identity.accountId ||
    plannerInput.signalDate !== cycle.identity.executionSessionDate ||
    plannerInput.submissionCutoffAt !== submissionCutoffAt
  ) {
    return Result.fail(error('binding', 'target planner identity must match the active autonomous cycle'))
  }
  if (
    plannerInput.decisionHash !== strategyDecisionHash ||
    plannerInput.policyHash !== policyHash ||
    input.policy.accountId !== cycle.identity.accountId
  ) {
    return Result.fail(error('binding', 'target planner decision and policy must match the compiled shadow inputs'))
  }
  const decision = input.compiledDecision
  if (!runtimeDecisionMatchesStrategy(decision, cycle.identity.strategyName)) {
    return Result.fail(error('binding', 'compiled decision variant must match the immutable cycle strategy'))
  }
  if (decision.sessionDate !== cycle.identity.executionSessionDate) {
    return Result.fail(error('binding', 'compiled strategy decision must match the immutable cycle session'))
  }
  if (
    isFlatExecutionTarget(decision) &&
    (input.submissionCutoffAt === undefined ||
      input.submissionCutoffAt <= plannerInput.observedAt ||
      input.riskInputs.some(
        ({ state }) => state.closeOnly !== true || state.closeOnlyExpiresAt !== input.submissionCutoffAt,
      ))
  ) {
    return Result.fail(error('binding', 'flat execution targets require the explicit bounded close-only lease'))
  }
  const intradayEntry = isProtectedEntryTarget(decision)
  const intradayClose = isFlatExecutionTarget(decision)
  const intradayDecision = intradayEntry || intradayClose
  const decisionMarketData = input.decisionMarketData ?? input.executionMarketData
  const executionMarketData = input.executionMarketData
  const decisionCalendar =
    decisionMarketData === undefined ? undefined : makeBoundExecutionCalendar(decisionMarketData.calendar, cycle.window)
  const executionCalendar =
    executionMarketData === undefined
      ? undefined
      : makeBoundExecutionCalendar(executionMarketData.calendar, cycle.window)
  if (intradayEntry) {
    const expected =
      isProtectedEntryTarget(decision) && decisionMarketData !== undefined
        ? canonicalHashV1Result(decisionMarketData.calendar)
        : Result.succeed(cycle.window.executionCalendarHash)
    if (Result.isFailure(expected) || decision.calendarHash !== expected.success)
      return Result.fail(error('binding', 'entry decision market hours differ from its bound source'))
  }
  if (intradayEntry && decisionMarketData?.purpose !== undefined) {
    return Result.fail(error('binding', 'intraday entry decision requires bar-and-trade market-data evidence'))
  }
  if (intradayEntry && !isSnapshotExecutionMarketDataBinding(executionMarketData)) {
    return Result.fail(error('binding', 'Jev entry requires a verified execution market-data snapshot binding'))
  }
  if (intradayClose && executionMarketData?.purpose !== IntradaySnapshotPurpose.Liquidation) {
    return Result.fail(error('binding', 'intraday close requires explicit liquidation market-data evidence'))
  }
  if (
    intradayClose &&
    executionMarketData !== undefined &&
    (executionMarketData.symbols.length !== decision.symbols.length ||
      executionMarketData.symbols.some((symbol, index) => symbol !== decision.symbols[index]))
  ) {
    return Result.fail(error('binding', 'intraday close market-data symbols must match the flat execution target'))
  }
  if (executionMarketData?.schemaVersion === reconciledPositionLiquidationBindingSchemaVersion) {
    const positions = plannerInput.brokerState.positions
      .filter(
        ({ symbol, quantityAtoms }) =>
          isFlatExecutionTarget(decision) && decision.symbols.includes(symbol) && BigInt(quantityAtoms) !== 0n,
      )
      .toSorted((left, right) => compareCodePoint(left.symbol, right.symbol))
    const bindingMatchesReconciliation =
      executionMarketData.reconciliationId === plannerInput.brokerState.reconciliation.reconciliationId &&
      executionMarketData.reconciliationHash === plannerInput.brokerState.reconciliation.contentHash &&
      executionMarketData.positionsObservedAt === plannerInput.brokerState.positionsObservedAt &&
      executionMarketData.positions.length === positions.length &&
      executionMarketData.positions.every((position, index) => {
        const expected = positions[index]
        return (
          expected !== undefined &&
          position.symbol === expected.symbol &&
          position.quantityAtoms === expected.quantityAtoms &&
          position.marketPriceMicros === expected.marketPriceMicros &&
          position.observedAt === expected.observedAt
        )
      })
    const narrowCloseTerms =
      plannerInput.schemaVersion === quoteBoundTargetPlannerInputSchemaVersion &&
      plannerInput.executionTerms.executionPurpose === 'forced-close' &&
      plannerInput.executionTerms.orderType === OrderType.Limit &&
      executionMarketData.symbols.every(
        (symbol) => plannerInput.executionTerms.timeInForce === cashSpotLimitTimeInForce(instrumentMarket(symbol)),
      ) &&
      plannerInput.executionTerms.priceReference === 'reconciled-broker-position-mark'
    if (!intradayClose || !bindingMatchesReconciliation || !narrowCloseTerms) {
      return Result.fail(
        error('binding', 'reconciled position evidence is authorized only for the exact close-only broker state'),
      )
    }
  }
  if (
    intradayDecision !== (executionMarketData !== undefined) ||
    (intradayEntry && decisionMarketData === undefined) ||
    (intradayEntry && decisionMarketData?.sessionDate !== cycle.identity.executionSessionDate) ||
    (intradayEntry &&
      (decisionCalendar === undefined ||
        Result.isFailure(decisionCalendar) ||
        decisionCalendar.success.executionCalendarHash !== cycle.window.executionCalendarHash)) ||
    (executionMarketData !== undefined && executionMarketData.sessionDate !== cycle.identity.executionSessionDate) ||
    (executionMarketData !== undefined &&
      (executionCalendar === undefined ||
        Result.isFailure(executionCalendar) ||
        executionCalendar.success.executionCalendarHash !== cycle.window.executionCalendarHash)) ||
    (intradayEntry && decisionMarketData?.snapshotId !== decision.snapshotId) ||
    (intradayEntry &&
      (snapshot.snapshotId !== decisionMarketData?.snapshotId ||
        snapshot.contentHash !== decisionMarketData.contentHash ||
        snapshot.finalizedAt !== decisionMarketData.observedAt))
  ) {
    return Result.fail(error('binding', 'execution market data must match the intraday strategy decision and cycle'))
  }
  const expectedPlanningWeights = isProtectedEntryTarget(input.compiledDecision)
    ? jevPlanningTargetWeights(input.compiledDecision)
    : input.compiledDecision.targetWeights
  const compiledWeightsHash = hashValue(
    expectedPlanningWeights,
    'contract',
    'compiled target weights are not canonicalizable',
  )
  if (Result.isFailure(compiledWeightsHash)) return Result.fail(compiledWeightsHash.failure)
  const plannedWeightsHash = hashValue(
    plannerInput.targetWeights,
    'contract',
    'planned target weights are not canonicalizable',
  )
  if (Result.isFailure(plannedWeightsHash)) return Result.fail(plannedWeightsHash.failure)
  if (compiledWeightsHash.success !== plannedWeightsHash.success) {
    return Result.fail(
      error('binding', 'compiled strategy decision must match the target planner weights and signal session'),
    )
  }
  if (plannerInput.observedAt < cycle.updatedAt) {
    return Result.fail(error('binding', 'shadow decision creation cannot precede the durable cycle state'))
  }
  return Result.succeed(undefined)
}

const validateRiskState = (
  input: ObserveShadowDecisionInput,
  riskInput: ShadowDeltaRiskInput,
  authority: Authority,
  commonExecutionSessionHash: string,
  plannerBrokerStateHash: string,
  plannerReconciliationHash: string,
): Result.Result<void, ShadowDecisionError> => {
  const { cycle, plannerInput, snapshot } = input
  const state = riskInput.state
  const authorityCompatible =
    state.closeOnly === true && authority === Authority.Execution
      ? state.authority.maximum === Authority.Execution &&
        (state.authority.effective === Authority.Execution || state.authority.effective === Authority.Observe)
      : state.authority.effective === authority
  if (!authorityCompatible) {
    return Result.fail(error('binding', `decision risk requires effective ${authority} authority`))
  }
  if (state.evaluatedAt !== plannerInput.observedAt) {
    return Result.fail(error('binding', 'shadow risk time must match target planning time'))
  }
  if (state.marketDataSymbol !== riskInput.symbol) {
    return Result.fail(error('binding', 'shadow risk market symbol must match its target delta'))
  }
  if (
    state.entryQuote !== undefined &&
    (input.executionMarketData === undefined ||
      !('maximumQuoteAgeMs' in input.executionMarketData) ||
      state.entryQuote.maximumAgeMs !==
        (isProtectedEntryTarget(input.compiledDecision)
          ? jevEntryQuoteMaximumAgeMs(
              input.compiledDecision,
              state.entryQuote.eventAt,
              input.executionMarketData.maximumQuoteAgeMs,
            )
          : input.executionMarketData.maximumQuoteAgeMs))
  )
    return Result.fail(error('binding', 'entry quote freshness must match its execution market-data binding'))
  const decisionMarketDataHash = input.executionMarketData?.contentHash ?? snapshot.contentHash
  if (
    state.marketDataHash !== decisionMarketDataHash ||
    state.executionMarketDataHash !== input.executionMarketData?.contentHash
  ) {
    return Result.fail(error('binding', 'shadow risk data must match the bound decision market data'))
  }
  if (input.executionMarketData === undefined)
    return Result.fail(error('binding', 'execution binding requires the verified current market snapshot'))
  if (
    state.executionSession.executionSession.date !== cycle.identity.executionSessionDate ||
    state.executionSession.executionSession.openAt !== cycle.window.executionOpenAt ||
    state.executionSession.executionSession.closeAt !== cycle.window.executionCloseAt ||
    state.executionSession.submissionCutoffAt !== cycle.window.submissionCutoffAt ||
    state.executionSession.submissionOpenAt < cycle.window.submissionOpenAt
  ) {
    return Result.fail(error('binding', 'shadow risk execution session must remain inside the immutable cycle window'))
  }
  if (state.executionSession.bindingHash !== commonExecutionSessionHash) {
    return Result.fail(error('binding', 'every target delta must use one execution-session binding'))
  }
  const plannedTarget = input.targetPlan.targets.find(({ symbol }) => symbol === riskInput.symbol)
  if (plannedTarget === undefined || state.referencePriceMicros !== plannedTarget.referencePriceMicros) {
    return Result.fail(
      error('binding', 'shadow risk must use the exact planned target price, account, and reconciliation state'),
    )
  }
  const riskStateHash = reconciledStateHash(state)
  if (Result.isFailure(riskStateHash))
    return Result.fail(error('contract', 'shadow risk broker state is not canonicalizable', riskStateHash.failure))
  const riskReconciliationHash = hashValue(
    state.reconciliation,
    'contract',
    'shadow risk reconciliation is not canonicalizable',
  )
  if (Result.isFailure(riskReconciliationHash)) return Result.fail(riskReconciliationHash.failure)
  return riskStateHash.success === plannerBrokerStateHash &&
    riskReconciliationHash.success === plannerReconciliationHash
    ? Result.succeed(undefined)
    : Result.fail(
        error('binding', 'shadow risk must use the exact target-planning price, account, and reconciliation state'),
      )
}

const makeRiskIntent = (
  input: IntentPlan,
  authorityGenerationHash?: string,
): Result.Result<ReferenceIntent | Intent, ShadowDecisionError> => {
  const decodedPlan = Result.mapError(decodeIntentPlanResult(input), (cause) =>
    error('contract', 'shadow target delta could not form a valid risk intent', cause),
  )
  if (Result.isFailure(decodedPlan)) return Result.fail(decodedPlan.failure)
  const invalidIntent = (cause: unknown) =>
    error('contract', 'shadow target delta could not form a valid risk intent', cause)
  return authorityGenerationHash === undefined
    ? Result.mapError(makeReferenceIntentResult(decodedPlan.success), invalidIntent)
    : Result.mapError(makeExecutionIntentFromDecodedPlan(decodedPlan.success, authorityGenerationHash), invalidIntent)
}

interface ShadowReduction {
  readonly reservedBuyingPower: bigint
  readonly dailyTradedNotional: bigint
  readonly projectedPositions: readonly Position[]
  readonly deltaRisk: readonly DeltaRiskEvaluation[]
  readonly riskBlock?: NonNullable<ExecutionDecisionDocument['riskBlock']>
}

interface ShadowReductionContext {
  readonly input: ObserveShadowDecisionInput
  readonly policyHash: string
  readonly riskInputs: ReadonlyMap<string, ShadowDeltaRiskInput>
  readonly targetsBySymbol: ReadonlyMap<string, PlannedTargetQuantity>
  readonly authority: Authority
  readonly authorityGenerationHash?: string
  readonly replanGenerationHash?: string
}

const reduceShadowDelta = (
  accumulator: ShadowReduction,
  targetIntent: TargetPlanResult['intentTargets'][number],
  context: ShadowReductionContext,
): Result.Result<ShadowReduction, ShadowDecisionError> => {
  const provided = context.riskInputs.get(targetIntent.symbol)
  if (provided === undefined) {
    return Result.fail(error('binding', 'planned target delta is missing its risk input'))
  }
  const protection = entryBracketProtection(
    targetIntent.symbol,
    targetIntent.quantityAtoms,
    targetIntent.createdAt,
    isProtectedEntryTarget(context.input.compiledDecision)
      ? context.input.compiledDecision.exitPolicy.plans[targetIntent.symbol]
      : undefined,
    regularEquitySessionCloseAt(
      provided.state.executionSession.calendar,
      provided.state.executionSession.executionSession.date,
    ),
  )
  const intent = makeRiskIntent(
    {
      schemaVersion: intentPlanSchemaVersion,
      ...targetIntent,
      notionalLimitMicros: provided.notionalLimitMicros,
      limitPriceMicros: provided.limitPriceMicros,
      ...(protection === undefined ? {} : { protection }),
      ...(context.replanGenerationHash === undefined ? {} : { replanGenerationHash: context.replanGenerationHash }),
    },
    context.authorityGenerationHash,
  )
  if (Result.isFailure(intent)) return Result.fail(intent.failure)
  // `provided.state` already passed full `StateSchema` validation (including order-book coherence);
  // updating only `reservedBuyingPowerMicros` and `dailyTradedNotionalMicros` preserves all order checks.
  const cumulativeStateInput = {
    ...provided.state,
    reservedBuyingPowerMicros: accumulator.reservedBuyingPower.toString(),
    dailyTradedNotionalMicros: accumulator.dailyTradedNotional.toString(),
  }
  const canSkipOrderRedecode =
    isVerifiedFrozenOrderArray(provided.state.orders) &&
    provided.state.orders.length > 0 &&
    (provided.state.settledOrderTail === undefined ||
      provided.state.settledOrderTail.latestObservedAt === provided.state.ordersObservedAt)
  const state = canSkipOrderRedecode
    ? Result.map(
        Result.mapError(decodeCumulativeStateResult({ ...cumulativeStateInput, orders: [] }), (cause) =>
          error('contract', 'cumulative shadow risk state is invalid', cause),
        ),
        (decodedState) => ({ ...decodedState, orders: provided.state.orders }),
      )
    : Result.mapError(decodeCumulativeStateResult(cumulativeStateInput), (cause) =>
        error('contract', 'cumulative shadow risk state is invalid', cause),
      )
  if (Result.isFailure(state)) return Result.fail(state.failure)
  const evaluation = evaluate({
    intent: intent.success,
    state: state.success,
    policy: context.input.policy,
    proposedPositions: accumulator.projectedPositions,
  })
  if (Result.isFailure(evaluation)) {
    return Result.fail(error('risk', 'shadow target risk evaluation failed', evaluation.failure))
  }
  const validOutcome =
    context.authority === Authority.Observe
      ? evaluation.success.decision.outcome === RiskOutcome.Blocked &&
        evaluation.success.decision.reasonCodes.some(isAuthorityNotGrantedReason)
      : evaluation.success.decision.outcome === RiskOutcome.Approved ||
        evaluation.success.decision.outcome === RiskOutcome.Blocked
  if (evaluation.success.policyHash !== context.policyHash || !validOutcome) {
    return Result.fail(error('risk', `${context.authority} decision risk outcome is incompatible with authority`))
  }
  const target = context.targetsBySymbol.get(targetIntent.symbol)
  if (target === undefined) {
    return Result.fail(error('contract', 'planned target delta is missing its final quantity'))
  }
  const orderNotional = BigInt(evaluation.success.metrics.orderNotionalMicros)
  const deltaRisk = [
    ...accumulator.deltaRisk,
    {
      notionalLimitMicros: provided.notionalLimitMicros,
      limitPriceMicros: provided.limitPriceMicros,
      ...(protection === undefined ? {} : { protection }),
      ...(context.authority === Authority.Execution
        ? {
            facts: {
              state: state.success,
              proposedPositions: accumulator.projectedPositions,
            },
          }
        : {}),
      evaluation: evaluation.success,
    },
  ]
  if (context.authority === Authority.Execution && evaluation.success.decision.outcome === RiskOutcome.Blocked) {
    return Result.succeed({
      ...accumulator,
      deltaRisk,
      riskBlock: {
        intentId: evaluation.success.decision.intentId,
        decisionId: evaluation.success.decision.decisionId,
        reasonCodes: evaluation.success.decision.reasonCodes,
      },
    })
  }
  return Result.succeed({
    reservedBuyingPower:
      accumulator.reservedBuyingPower +
      (protection?._tag === 'EquityShortBracket'
        ? (orderNotional * 3n + 1n) / 2n
        : targetIntent.side === OrderSide.Buy
          ? orderNotional
          : 0n),
    dailyTradedNotional: accumulator.dailyTradedNotional + orderNotional,
    projectedPositions: projectTargetPosition(
      accumulator.projectedPositions,
      target,
      context.input.plannerInput.accountId,
      provided.state.positionsObservedAt,
    ),
    deltaRisk,
  })
}

interface ShadowDecisionContext {
  readonly planningBrokerStateHash: string
  readonly input: ObserveShadowDecisionInput
  readonly strategyDecisionHash: string
  readonly policyHash: string
}

interface PreparedShadowRisk {
  readonly input: ObserveShadowDecisionInput
  readonly policyHash: string
  readonly riskInputs: ReadonlyMap<string, ShadowDeltaRiskInput>
  readonly targetsBySymbol: ReadonlyMap<string, PlannedTargetQuantity>
  readonly baseReservedBuyingPower: string
  readonly baseDailyTradedNotional: string
  readonly initialPositions: readonly Position[]
}

const decodeShadowDecisionContext = (
  inputValue: unknown,
  options?: ShadowDecisionValidationOptions,
): Result.Result<ShadowDecisionContext, ShadowDecisionError> => {
  const decoded = Result.mapError(decodeObserveShadowDecisionInputFast(inputValue), (cause) =>
    error('contract', 'shadow decision input failed its domain contract', cause),
  )
  if (Result.isFailure(decoded)) return Result.fail(decoded.failure)
  const compiledDecision = compiledDecisionOf(decoded.success.compiledDecision, options)
  if (Result.isFailure(compiledDecision)) return Result.fail(compiledDecision.failure)
  const executionMarketData =
    decoded.success.executionMarketData === undefined
      ? Result.succeed(undefined)
      : isOwnedExecutionMarketDataBinding(decoded.success.executionMarketData)
        ? Result.succeed(decoded.success.executionMarketData)
        : Result.mapError(decodeExecutionMarketDataBindingResult(decoded.success.executionMarketData), (cause) =>
            error('contract', 'execution market-data binding is invalid', cause),
          )
  if (Result.isFailure(executionMarketData)) return Result.fail(executionMarketData.failure)
  const decisionMarketData =
    decoded.success.decisionMarketData === undefined
      ? Result.succeed(undefined)
      : isOwnedExecutionMarketDataBinding(decoded.success.decisionMarketData)
        ? Result.succeed(decoded.success.decisionMarketData)
        : Result.mapError(decodeExecutionMarketDataBindingResult(decoded.success.decisionMarketData), (cause) =>
            error('contract', 'decision market-data binding is invalid', cause),
          )
  if (Result.isFailure(decisionMarketData)) return Result.fail(decisionMarketData.failure)
  const rawPlannerOrders = decoded.success.plannerInput.brokerState.orders
  const frozenPlannerOrders = internVerifiedFrozenOrders(rawPlannerOrders)
  const sameInternedOrderList = (left: typeof frozenPlannerOrders, right: typeof frozenPlannerOrders): boolean => {
    if (left === right) return true
    if (left.length !== right.length) return false
    for (let index = 0; index < left.length; index++) {
      if (left[index] !== right[index]) return false
    }
    return true
  }
  const internedRiskInputs =
    decoded.success.riskInputs.length === 0
      ? decoded.success.riskInputs
      : decoded.success.riskInputs.map((riskInput) => {
          const riskOrders = internVerifiedFrozenOrders(riskInput.state.orders)
          const sharedOrders = sameInternedOrderList(riskOrders, frozenPlannerOrders) ? frozenPlannerOrders : riskOrders
          return sharedOrders === riskInput.state.orders
            ? riskInput
            : { ...riskInput, state: { ...riskInput.state, orders: sharedOrders } }
        })
  const plannerInput =
    frozenPlannerOrders === rawPlannerOrders
      ? decoded.success.plannerInput
      : {
          ...decoded.success.plannerInput,
          brokerState: { ...decoded.success.plannerInput.brokerState, orders: frozenPlannerOrders },
        }
  let normalizedCompiledDecision = compiledDecision.success
  if (normalizedCompiledDecision.schemaVersion === 'bayn.jev-exit-target.v5') {
    const rawExitOrders = normalizedCompiledDecision.evidence.portfolio.brokerState.orders
    const internedExitOrders = internVerifiedFrozenOrders(rawExitOrders)
    const sharedExitOrders = sameInternedOrderList(internedExitOrders, frozenPlannerOrders)
      ? frozenPlannerOrders
      : internedExitOrders
    if (sharedExitOrders !== rawExitOrders) {
      normalizedCompiledDecision = replaceVerifiedExitTargetOrders(normalizedCompiledDecision, sharedExitOrders)
    }
  }
  const rawExecutionMarketDataRows =
    isPlainDataRecord(inputValue) &&
    verifiedExecutionMarketDataRowsSnapshot(inputValue['executionMarketDataRows']) !== undefined
      ? (inputValue['executionMarketDataRows'] as PersistedExecutionMarketDataRows)
      : undefined
  const executionMarketDataRows =
    rawExecutionMarketDataRows !== undefined &&
    decoded.success.executionMarketDataRows !== undefined &&
    isDeepStrictEqual(decoded.success.executionMarketDataRows, rawExecutionMarketDataRows)
      ? rawExecutionMarketDataRows
      : decoded.success.executionMarketDataRows
  const {
    submissionCutoffAt,
    decisionMarketData: _,
    executionMarketData: __,
    executionMarketDataRows: ___,
    ...decodedInput
  } = decoded.success
  const input: ObserveShadowDecisionInput = {
    ...decodedInput,
    plannerInput,
    riskInputs: internedRiskInputs,
    compiledDecision: normalizedCompiledDecision,
    ...(executionMarketDataRows === undefined ? {} : { executionMarketDataRows }),
    ...(decisionMarketData.success === undefined ? {} : { decisionMarketData: decisionMarketData.success }),
    ...(executionMarketData.success === undefined ? {} : { executionMarketData: executionMarketData.success }),
    ...(submissionCutoffAt === undefined ? {} : { submissionCutoffAt }),
  }
  const knownStrategyDecisionHash =
    verifiedJevEntryTargetHash(input.compiledDecision, options) ??
    verifiedJevExitTargetHash(input.compiledDecision, options)
  const strategyDecisionHash =
    knownStrategyDecisionHash !== undefined
      ? Result.succeed(knownStrategyDecisionHash)
      : hashValue(input.compiledDecision, 'contract', 'compiled strategy decision is not canonicalizable')
  if (Result.isFailure(strategyDecisionHash)) return Result.fail(strategyDecisionHash.failure)
  const policyHash = hashValue(input.policy, 'contract', 'shadow risk policy is not canonicalizable')
  if (Result.isFailure(policyHash)) return Result.fail(policyHash.failure)
  const planningBrokerStateHash = reconciledStateHash(input.plannerInput.brokerState)
  if (Result.isFailure(planningBrokerStateHash))
    return Result.fail(
      error('contract', 'planning broker state hash could not be derived', planningBrokerStateHash.failure),
    )
  return Result.succeed({
    input,
    planningBrokerStateHash: planningBrokerStateHash.success,
    strategyDecisionHash: strategyDecisionHash.success,
    policyHash: policyHash.success,
  })
}

const validateShadowPlanningBindings = (context: ShadowDecisionContext): Result.Result<void, ShadowDecisionError> => {
  const { input, policyHash, strategyDecisionHash } = context
  const binding = validateBindings(input, strategyDecisionHash, policyHash)
  if (Result.isFailure(binding)) return Result.fail(binding.failure)
  const plannerInputHash = hashValue(input.plannerInput, 'contract', 'target planner input is not canonicalizable')
  if (Result.isFailure(plannerInputHash)) return Result.fail(plannerInputHash.failure)
  if (input.targetPlan.inputHash !== plannerInputHash.success) {
    return Result.fail(error('binding', 'target plan must match the exact planner input'))
  }
  if (input.targetPlan.status !== TargetPlanStatus.Planned && input.riskInputs.length !== 0) {
    return Result.fail(error('binding', 'NO_TRADE and BLOCKED target plans cannot retain ignored risk inputs'))
  }
  if (
    input.targetPlan.status === TargetPlanStatus.Planned &&
    input.targetPlan.intentTargets.length !== input.riskInputs.length
  ) {
    return Result.fail(error('binding', 'planned target deltas require exactly one risk input per symbol'))
  }
  return Result.succeed(undefined)
}

const prepareShadowRisk = (context: ShadowDecisionContext): Result.Result<PreparedShadowRisk, ShadowDecisionError> => {
  const { input } = context
  const riskInputs = new Map(input.riskInputs.map((riskInput) => [riskInput.symbol, riskInput]))
  if (riskInputs.size !== input.riskInputs.length) {
    return Result.fail(error('binding', 'shadow risk inputs must contain unique symbols'))
  }
  const firstRiskInput = input.riskInputs[0]
  const baseReservedBuyingPower = firstRiskInput?.state.reservedBuyingPowerMicros ?? '0'
  const baseDailyTradedNotional = firstRiskInput?.state.dailyTradedNotionalMicros ?? '0'
  const commonExecutionSessionHash = firstRiskInput?.state.executionSession.bindingHash ?? ''
  const plannerReconciliationHash = hashValue(
    input.plannerInput.brokerState.reconciliation,
    'contract',
    'target-planning reconciliation is not canonicalizable',
  )
  if (Result.isFailure(plannerReconciliationHash)) return Result.fail(plannerReconciliationHash.failure)

  for (const candidate of input.riskInputs) {
    if (
      candidate.state.reservedBuyingPowerMicros !== baseReservedBuyingPower ||
      candidate.state.dailyTradedNotionalMicros !== baseDailyTradedNotional
    ) {
      return Result.fail(
        error('binding', 'every shadow risk input must start from one reservation and daily-notional state'),
      )
    }
    const stateValidation = validateRiskState(
      input,
      candidate,
      firstRiskInput?.state.authority.effective ?? Authority.Observe,
      commonExecutionSessionHash,
      context.planningBrokerStateHash,
      plannerReconciliationHash.success,
    )
    if (Result.isFailure(stateValidation)) return Result.fail(stateValidation.failure)
  }

  const targetsBySymbol = new Map(input.targetPlan.targets.map((target) => [target.symbol, target]))
  let initialPositions: readonly Position[] = []
  if (input.targetPlan.status === TargetPlanStatus.Planned) {
    const revalued = revalueInitialPositions(
      firstRiskInput?.state.positions ?? input.plannerInput.brokerState.positions,
      input.plannerInput.referencePrices.priceMicros,
      input.plannerInput.schemaVersion === quoteBoundTargetPlannerInputSchemaVersion &&
        input.plannerInput.executionTerms.executionPurpose !== undefined,
    )
    if (Result.isFailure(revalued)) return Result.fail(revalued.failure)
    initialPositions = revalued.success
  }
  return Result.succeed({
    input,
    policyHash: context.policyHash,
    riskInputs,
    targetsBySymbol,
    baseReservedBuyingPower,
    baseDailyTradedNotional,
    initialPositions,
  })
}

const reduceShadowRisk = (
  prepared: PreparedShadowRisk,
  authority: Authority,
  authorityGenerationHash?: string,
  replanGenerationHash?: string,
): Result.Result<ShadowReduction, ShadowDecisionError> =>
  prepared.input.targetPlan.intentTargets.reduce<Result.Result<ShadowReduction, ShadowDecisionError>>(
    (accumulator, targetIntent) =>
      Result.flatMap(accumulator, (state) =>
        state.riskBlock !== undefined
          ? Result.succeed(state)
          : reduceShadowDelta(state, targetIntent, {
              input: prepared.input,
              policyHash: prepared.policyHash,
              riskInputs: prepared.riskInputs,
              targetsBySymbol: prepared.targetsBySymbol,
              authority,
              ...(authorityGenerationHash === undefined ? {} : { authorityGenerationHash }),
              ...(replanGenerationHash === undefined ? {} : { replanGenerationHash }),
            }),
      ),
    Result.succeed({
      reservedBuyingPower: BigInt(prepared.baseReservedBuyingPower),
      dailyTradedNotional: BigInt(prepared.baseDailyTradedNotional),
      projectedPositions: prepared.initialPositions,
      deltaRisk: [],
    }),
  )

const assembleShadowDecisionDocument = (
  context: ShadowDecisionContext,
  reduction: ShadowReduction,
): Result.Result<ObserveShadowDecisionDocument, ShadowDecisionError> => {
  const { input, policyHash, strategyDecisionHash } = context
  const document = Result.mapError(
    makeObserveShadowDecisionDocument({
      schemaVersion: observeShadowDecisionSchemaVersion,
      mode: 'OBSERVE',
      dispatchable: false,
      bindings: {
        strategyName: input.plannerInput.strategyName,
        cycleId: input.cycle.identity.cycleId,
        strategyProtocolHash: input.cycle.identity.strategyProtocolHash,
        snapshotId: input.snapshot.snapshotId,
        snapshotContentHash: input.snapshot.contentHash,
        snapshotFinalizedAt: input.snapshot.finalizedAt,
        strategyDecisionHash,
        policyHash,
        accountId: input.plannerInput.accountId,
        planningBrokerStateHash: context.planningBrokerStateHash,
        reconciliationId: input.plannerInput.brokerState.reconciliation.reconciliationId,
        reconciliationHash: input.plannerInput.brokerState.reconciliation.contentHash,
        ...(input.decisionMarketData === undefined ? {} : { decisionMarketData: input.decisionMarketData }),
        ...(input.executionMarketData === undefined ? {} : { executionMarketData: input.executionMarketData }),
      },
      targetPlan: input.targetPlan,
      deltaRisk: reduction.deltaRisk,
      submissionCutoffAt: input.cycle.window.submissionCutoffAt,
      expiresAt: input.cycle.window.submissionCutoffAt,
      createdAt: input.plannerInput.observedAt,
    }),
    (cause) => error('contract', 'shadow decision document failed durable contract validation', cause),
  )
  if (Result.isFailure(document)) return Result.fail(document.failure)
  if (
    input.cycle.bindings.decisionHash !== undefined &&
    input.cycle.bindings.decisionHash !== document.success.contentHash
  ) {
    return Result.fail(error('binding', 'shadow document must match the immutable cycle decision binding'))
  }
  return document
}

const reduceObserveShadowDecision = (
  inputValue: unknown,
  options?: ShadowDecisionValidationOptions,
): Result.Result<ObserveShadowDecisionDocument, ShadowDecisionError> =>
  Result.flatMap(decodeShadowDecisionContext(inputValue, options), (context) =>
    context.input.plannerInput.entrySizingControl !== undefined
      ? Result.fail(error('binding', 'observe shadow decisions cannot bind a replay entry sizing control'))
      : context.input.plannerInput.freshAnchorControl !== undefined ||
          context.input.plannerInput.freshAnchorEvaluation !== undefined
        ? Result.fail(error('binding', 'observe shadow decisions cannot bind a replay fresh-anchor control'))
        : Result.flatMap(validateShadowPlanningBindings(context), () =>
            Result.flatMap(prepareShadowRisk(context), (prepared) =>
              Result.flatMap(reduceShadowRisk(prepared, Authority.Observe), (reduction) =>
                assembleShadowDecisionDocument(context, reduction),
              ),
            ),
          ),
  )

export const constructObserveShadowDecision = (
  input: unknown,
  options?: ShadowDecisionValidationOptions,
): Effect.Effect<ObserveShadowDecisionDocument, ShadowDecisionError> =>
  Effect.suspend(() => Effect.fromResult(reduceObserveShadowDecision(input, options))).pipe(
    withObservedStage('bayn.execution.decision-build', { operation: Authority.Observe }),
  )

const recordPlannerInput = (
  input: TargetPlannerInput,
  decision: RuntimeStrategyDecision,
): NonNullable<ExecutionDecisionDocument['plannerInput']> => {
  const observed = strategyDecisionBrokerState(decision)
  if (observed === undefined) return input
  const { brokerState, ...facts } = input
  // A fresh reconciliation can attest to the same account, orders and positions.
  const { reconciliation } = brokerState
  if (!canonicalJsonEqualV1(brokerState, { ...observed, reconciliation })) return input
  return canonicalJsonEqualV1(reconciliation, observed.reconciliation)
    ? facts
    : { ...facts, refreshedReconciliation: reconciliation }
}

const assembleExecutionDecisionDocument = (
  context: ShadowDecisionContext,
  reduction: ShadowReduction,
  authorityGenerationHash: string,
  executionSession: ExecutionSessionBinding,
  riskContext: ExecutionDecisionInput['riskContext'],
  submissionCutoffAt: string,
  replanGenerationHash?: string,
  entryLimitSlippageBps?: number,
  entryLimitSlippageBpsBySymbol?: Readonly<Record<string, number>>,
  closeLimitSlippageBps?: number,
  closeCorroborationSnapshot?: PersistedCloseCorroborationSnapshot,
  options?: ShadowDecisionValidationOptions,
): Result.Result<ExecutionDecisionDocument, ShadowDecisionError> => {
  const { input, policyHash, strategyDecisionHash } = context
  return Result.mapError(
    makeExecutionDecisionDocument(
      {
        schemaVersion: executionCycleDecisionSchemaVersion,
        mode: legacyExecutionAuthorityToken,
        dispatchable: reduction.riskBlock === undefined,
        bindings: {
          strategyName: input.plannerInput.strategyName,
          cycleId: input.cycle.identity.cycleId,
          qualificationRunId: input.cycle.identity.qualificationRunId,
          strategyProtocolHash: input.cycle.identity.strategyProtocolHash,
          snapshotId: input.snapshot.snapshotId,
          snapshotContentHash: input.snapshot.contentHash,
          snapshotFinalizedAt: input.snapshot.finalizedAt,
          strategyDecisionHash,
          policyHash,
          accountId: input.plannerInput.accountId,
          planningBrokerStateHash: context.planningBrokerStateHash,
          reconciliationId: input.plannerInput.brokerState.reconciliation.reconciliationId,
          reconciliationHash: input.plannerInput.brokerState.reconciliation.contentHash,
          authorityGenerationHash,
          riskContext,
          ...(input.decisionMarketData === undefined ? {} : { decisionMarketData: input.decisionMarketData }),
          ...(input.executionMarketData === undefined ? {} : { executionMarketData: input.executionMarketData }),
        },
        executionSession,
        strategyDecision: input.compiledDecision,
        ...(input.decisionMarketDataRows === undefined ? {} : { decisionMarketDataRows: input.decisionMarketDataRows }),
        ...(input.executionMarketDataRows === undefined
          ? {}
          : { executionMarketDataRows: input.executionMarketDataRows }),
        ...(closeCorroborationSnapshot === undefined ? {} : { closeCorroborationSnapshot }),
        plannerInput: recordPlannerInput(input.plannerInput, input.compiledDecision),
        riskPolicy: input.policy,
        ...(entryLimitSlippageBps === undefined ? {} : { entryLimitSlippageBps }),
        ...(entryLimitSlippageBpsBySymbol === undefined ? {} : { entryLimitSlippageBpsBySymbol }),
        ...(closeLimitSlippageBps === undefined ? {} : { closeLimitSlippageBps }),
        targetPlan: input.targetPlan,
        // validateRiskState has already verified every risk input against this exact planner snapshot.
        deltaRisk:
          isProtectedEntryTarget(input.compiledDecision) || isFlatExecutionTarget(input.compiledDecision)
            ? reduction.deltaRisk.map((risk) =>
                risk.facts === undefined
                  ? risk
                  : {
                      ...risk,
                      facts: { ...risk.facts, state: { ...risk.facts.state, orders: 'PLANNER' as const } },
                    },
              )
            : reduction.deltaRisk,
        orderedIntentIds: reduction.deltaRisk.map((risk) => risk.evaluation.input.intentId),
        ...(reduction.riskBlock === undefined ? {} : { riskBlock: reduction.riskBlock }),
        ...(replanGenerationHash === undefined ? {} : { replanGenerationHash }),
        submissionCutoffAt,
        expiresAt: submissionCutoffAt,
        createdAt: input.plannerInput.observedAt,
      },
      options,
    ),
    (cause) => error('contract', 'execution decision document failed durable contract validation', cause),
  )
}

export const constructExecutionDecision = (
  input: ExecutionDecisionInput,
  options?: ShadowDecisionValidationOptions,
): Effect.Effect<ExecutionDecisionDocument, ShadowDecisionError> =>
  Effect.suspend(() =>
    Effect.fromResult(
      Result.flatMap(
        decodeShadowDecisionContext(
          {
            cycle: input.cycle,
            snapshot: input.snapshot,
            compiledDecision: input.compiledDecision,
            ...(input.decisionMarketDataRows === undefined
              ? {}
              : { decisionMarketDataRows: input.decisionMarketDataRows }),
            ...(input.executionMarketDataRows === undefined
              ? {}
              : { executionMarketDataRows: input.executionMarketDataRows }),
            ...(input.decisionMarketData === undefined ? {} : { decisionMarketData: input.decisionMarketData }),
            ...(input.executionMarketData === undefined ? {} : { executionMarketData: input.executionMarketData }),
            plannerInput: input.plannerInput,
            targetPlan: input.targetPlan,
            policy: input.policy,
            riskInputs: input.riskInputs,
            ...(input.submissionCutoffAt === undefined ? {} : { submissionCutoffAt: input.submissionCutoffAt }),
          },
          options,
        ),
        (context) =>
          Result.flatMap(validateShadowPlanningBindings(context), () =>
            Result.flatMap(prepareShadowRisk(context), (prepared) =>
              Result.flatMap(
                reduceShadowRisk(
                  prepared,
                  Authority.Execution,
                  input.authorityGenerationHash,
                  input.replanGenerationHash,
                ),
                (reduction) =>
                  assembleExecutionDecisionDocument(
                    context,
                    reduction,
                    input.authorityGenerationHash,
                    input.executionSession,
                    input.riskContext,
                    input.submissionCutoffAt ?? input.cycle.window.submissionCutoffAt,
                    input.replanGenerationHash,
                    input.entryLimitSlippageBps,
                    input.entryLimitSlippageBpsBySymbol,
                    input.closeLimitSlippageBps,
                    input.closeCorroborationSnapshot,
                    options,
                  ),
              ),
            ),
          ),
      ),
    ),
  ).pipe(withObservedStage('bayn.execution.decision-build', { operation: Authority.Execution }))
