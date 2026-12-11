import { Data, Effect, Result } from 'effect'

import {
  ReplaceOrderError,
  ReplaceOrderErrorKind,
  type ReplaceOrderReceipt,
  type ReplaceStopOrderInput,
} from '../broker/alpaca/client'
import { PositionSide, U128_MAX, type Order } from '../broker/alpaca/model'
import {
  buildAtomicStopReplaceRequest,
  type AtomicStopReplaceRequest,
  type StopLegReplaceRequestInput,
} from '../broker/alpaca/replace-order'
import { instrumentMarket, MarketKind } from '../instruments'
import {
  computeCausalRatchetedStopMicros,
  type JevProfitabilityPolicy,
  type JevProfitabilitySide,
} from '../jev/profitability-policy'

export type BreakevenRatchetErrorReason =
  | 'UNSUPPORTED_MARKET'
  | 'INVALID_PRICE'
  | 'INVALID_INITIAL_STOP'
  | 'CURRENT_STOP_LOOSER_THAN_INITIAL'
  | 'INVALID_TAKE_PROFIT'
  | 'INVALID_POLICY'
  | 'CAUSAL_STOP_COMPUTATION_FAILED'
  | 'TARGET_STOP_CROSSES_TAKE_PROFIT'
  | 'REPLACE_REQUEST_BUILD_FAILED'

export class BreakevenRatchetError extends Data.TaggedError('BreakevenRatchetError')<{
  readonly reason: BreakevenRatchetErrorReason
  readonly message: string
  readonly field?: string
}> {}

export type CausalRatchetPolicy = Pick<JevProfitabilityPolicy, 'breakevenRatchet' | 'trailingStop'>

export interface BreakevenRatchetPlanInput {
  readonly brokerOrderId: string
  readonly currentClientOrderId: string
  readonly existingClientOrderIds?: readonly string[]
  readonly symbol: string
  readonly side: PositionSide
  readonly entryPriceMicros: bigint
  readonly initialStopPriceMicros: bigint
  readonly currentStopPriceMicros: bigint
  /** Highest (LONG) or lowest (SHORT) completed-bar favorable price observed strictly before this decision. */
  readonly peakFavorablePriceMicros: bigint
  /** Optional current market price for pre-flight retrace detection before issuing PATCH. */
  readonly currentMarketPriceMicros?: bigint
  /** Optional sealed take-profit limit price on the OCO/bracket sibling leg. */
  readonly takeProfitLimitPriceMicros?: bigint
  readonly limitSlippageBps: number
  readonly policy: CausalRatchetPolicy
  readonly ratchetKey?: string
}

export type BreakevenRatchetHoldReason = 'POLICY_DISABLED' | 'NO_TIGHTENING_REQUIRED'

export type BreakevenRatchetPlan =
  | {
      readonly _tag: 'Hold'
      readonly reason: BreakevenRatchetHoldReason
      readonly currentStopPriceMicros: bigint
      readonly targetStopPriceMicros: bigint
      readonly keepExistingStopActive: true
    }
  | {
      readonly _tag: 'RetraceRequiresExitCheck'
      readonly reason: 'MARKET_ALREADY_THROUGH_TARGET_STOP'
      readonly currentStopPriceMicros: bigint
      readonly targetStopPriceMicros: bigint
      readonly currentMarketPriceMicros: bigint
      readonly keepExistingStopActive: true
      readonly evaluateImmediateProtectiveExit: true
    }
  | {
      readonly _tag: 'Replace'
      readonly currentStopPriceMicros: bigint
      readonly targetStopPriceMicros: bigint
      readonly replaceInput: StopLegReplaceRequestInput
      readonly request: AtomicStopReplaceRequest
    }

export interface ExecuteBreakevenRatchetInput extends BreakevenRatchetPlanInput {
  readonly expectedQuantityAtoms?: string
  readonly parentBrokerOrderId?: string
  readonly priorTakeProfitLeg?: Order
  readonly timeoutMs?: number
}

export type StopOrderReplacer = (input: ReplaceStopOrderInput) => Effect.Effect<ReplaceOrderReceipt, ReplaceOrderError>

export type BreakevenRatchetExecutionOutcome =
  | {
      readonly _tag: 'Held'
      readonly reason: BreakevenRatchetHoldReason
      readonly currentStopPriceMicros: bigint
      readonly targetStopPriceMicros: bigint
      readonly existingStopPreserved: true
    }
  | {
      readonly _tag: 'Replaced'
      readonly receipt: ReplaceOrderReceipt
      readonly priorStopPriceMicros: bigint
      readonly newStopPriceMicros: bigint
      readonly newStopLimitPriceMicros: bigint
      readonly existingStopPreserved: false
    }
  | {
      readonly _tag: 'RetraceExitCheckRequired'
      readonly source: 'PREFLIGHT_MARKET_CHECK' | 'BROKER_422_STOP_CROSSED_MARKET'
      readonly currentStopPriceMicros: bigint
      readonly targetStopPriceMicros: bigint
      readonly currentMarketPriceMicros?: bigint
      readonly existingStopPreserved: true
      readonly evaluateImmediateProtectiveExit: true
      readonly brokerError?: ReplaceOrderError
    }
  | {
      readonly _tag: 'ReconcileRequired'
      readonly reason: 'ORDER_ALREADY_FILLED' | 'ORDER_UNREPLACEABLE'
      readonly currentStopPriceMicros: bigint
      readonly targetStopPriceMicros: bigint
      readonly existingStopPreserved: false
      readonly requiresBrokerReconciliation: true
      readonly brokerError: ReplaceOrderError
    }
  | {
      readonly _tag: 'DeferredRetryable'
      readonly reason: 'RATE_LIMITED' | 'BROKER_SERVER_ERROR' | 'TRANSPORT_ERROR' | 'TIMEOUT'
      readonly currentStopPriceMicros: bigint
      readonly targetStopPriceMicros: bigint
      readonly existingStopPreserved: boolean
      readonly requiresStateReadback: boolean
      readonly retryNotBefore?: string
      readonly brokerError: ReplaceOrderError
    }

const failPlan = (
  reason: BreakevenRatchetErrorReason,
  message: string,
  field?: string,
): Result.Result<never, BreakevenRatchetError> =>
  Result.fail(new BreakevenRatchetError({ reason, message, ...(field === undefined ? {} : { field }) }))

const isPositiveMicros = (value: bigint): boolean => typeof value === 'bigint' && value > 0n && value <= U128_MAX

const toProfitabilitySide = (side: PositionSide): JevProfitabilitySide =>
  side === PositionSide.Long ? 'LONG' : 'SHORT'

const validatePolicy = (policy: CausalRatchetPolicy): Result.Result<void, BreakevenRatchetError> => {
  const { breakevenRatchet, trailingStop } = policy
  if (breakevenRatchet.mode === 'entry_breakeven') {
    if (
      !Number.isSafeInteger(breakevenRatchet.activateFavorableBps) ||
      breakevenRatchet.activateFavorableBps <= 0 ||
      !Number.isSafeInteger(breakevenRatchet.offsetBps) ||
      breakevenRatchet.offsetBps < 0 ||
      breakevenRatchet.offsetBps > breakevenRatchet.activateFavorableBps
    ) {
      return failPlan(
        'INVALID_POLICY',
        'breakevenRatchet requires positive activateFavorableBps and 0 <= offsetBps <= activateFavorableBps',
        'policy.breakevenRatchet',
      )
    }
  }
  if (trailingStop.mode === 'peak_favorable') {
    if (
      !Number.isSafeInteger(trailingStop.activateFavorableBps) ||
      trailingStop.activateFavorableBps <= 0 ||
      !Number.isSafeInteger(trailingStop.trailDistanceBps) ||
      trailingStop.trailDistanceBps <= 0 ||
      trailingStop.trailDistanceBps > trailingStop.activateFavorableBps
    ) {
      return failPlan(
        'INVALID_POLICY',
        'trailingStop requires positive activateFavorableBps and 0 < trailDistanceBps <= activateFavorableBps',
        'policy.trailingStop',
      )
    }
  }
  return Result.succeed(undefined)
}

export const planCausalBreakevenStopRatchet = (
  input: BreakevenRatchetPlanInput,
): Result.Result<BreakevenRatchetPlan, BreakevenRatchetError> =>
  Result.gen(function* () {
    if (instrumentMarket(input.symbol) !== MarketKind.Equity) {
      return yield* failPlan(
        'UNSUPPORTED_MARKET',
        `causal breakeven stop ratchet is only supported for equities (got ${input.symbol})`,
        'symbol',
      )
    }

    if (
      !isPositiveMicros(input.entryPriceMicros) ||
      !isPositiveMicros(input.initialStopPriceMicros) ||
      !isPositiveMicros(input.currentStopPriceMicros) ||
      !isPositiveMicros(input.peakFavorablePriceMicros) ||
      (input.currentMarketPriceMicros !== undefined && !isPositiveMicros(input.currentMarketPriceMicros)) ||
      (input.takeProfitLimitPriceMicros !== undefined && !isPositiveMicros(input.takeProfitLimitPriceMicros))
    ) {
      return yield* failPlan('INVALID_PRICE', 'all causal breakeven ratchet prices must be positive u128 micros')
    }

    yield* validatePolicy(input.policy)

    const long = input.side === PositionSide.Long
    if (
      long
        ? input.initialStopPriceMicros >= input.entryPriceMicros
        : input.initialStopPriceMicros <= input.entryPriceMicros
    ) {
      return yield* failPlan(
        'INVALID_INITIAL_STOP',
        long
          ? 'long initial stop must lie strictly below entryPriceMicros'
          : 'short initial stop must lie strictly above entryPriceMicros',
        'initialStopPriceMicros',
      )
    }

    if (
      long
        ? input.currentStopPriceMicros < input.initialStopPriceMicros
        : input.currentStopPriceMicros > input.initialStopPriceMicros
    ) {
      return yield* failPlan(
        'CURRENT_STOP_LOOSER_THAN_INITIAL',
        long
          ? 'long currentStopPriceMicros must not be looser than initialStopPriceMicros'
          : 'short currentStopPriceMicros must not be looser than initialStopPriceMicros',
        'currentStopPriceMicros',
      )
    }

    if (input.takeProfitLimitPriceMicros !== undefined) {
      const tp = input.takeProfitLimitPriceMicros
      if (
        long
          ? tp <= input.entryPriceMicros || input.currentStopPriceMicros >= tp
          : tp >= input.entryPriceMicros || input.currentStopPriceMicros <= tp
      ) {
        return yield* failPlan(
          'INVALID_TAKE_PROFIT',
          'takeProfitLimitPriceMicros must stay strictly on the profitable side of entry and current stop',
          'takeProfitLimitPriceMicros',
        )
      }
    }

    const targetStopPriceMicros = yield* Result.try({
      try: () =>
        computeCausalRatchetedStopMicros({
          side: toProfitabilitySide(input.side),
          entryPriceMicros: input.entryPriceMicros,
          initialStopMicros: input.initialStopPriceMicros,
          currentStopMicros: input.currentStopPriceMicros,
          peakFavorablePriceMicros: input.peakFavorablePriceMicros,
          policy: input.policy,
        }),
      catch: (cause) =>
        new BreakevenRatchetError({
          reason: 'CAUSAL_STOP_COMPUTATION_FAILED',
          message: cause instanceof Error ? cause.message : 'failed to compute causal ratcheted stop',
        }),
    })

    if (input.policy.breakevenRatchet.mode === 'disabled' && input.policy.trailingStop.mode === 'disabled') {
      return {
        _tag: 'Hold',
        reason: 'POLICY_DISABLED',
        currentStopPriceMicros: input.currentStopPriceMicros,
        targetStopPriceMicros,
        keepExistingStopActive: true,
      } satisfies BreakevenRatchetPlan
    }

    const tightened = long
      ? targetStopPriceMicros > input.currentStopPriceMicros
      : targetStopPriceMicros < input.currentStopPriceMicros

    if (!tightened) {
      return {
        _tag: 'Hold',
        reason: 'NO_TIGHTENING_REQUIRED',
        currentStopPriceMicros: input.currentStopPriceMicros,
        targetStopPriceMicros,
        keepExistingStopActive: true,
      } satisfies BreakevenRatchetPlan
    }

    if (
      input.takeProfitLimitPriceMicros !== undefined &&
      (long
        ? targetStopPriceMicros >= input.takeProfitLimitPriceMicros
        : targetStopPriceMicros <= input.takeProfitLimitPriceMicros)
    ) {
      return yield* failPlan(
        'TARGET_STOP_CROSSES_TAKE_PROFIT',
        'computed causal target stop crosses or touches takeProfitLimitPriceMicros',
        'takeProfitLimitPriceMicros',
      )
    }

    if (
      input.currentMarketPriceMicros !== undefined &&
      (long
        ? input.currentMarketPriceMicros <= targetStopPriceMicros
        : input.currentMarketPriceMicros >= targetStopPriceMicros)
    ) {
      return {
        _tag: 'RetraceRequiresExitCheck',
        reason: 'MARKET_ALREADY_THROUGH_TARGET_STOP',
        currentStopPriceMicros: input.currentStopPriceMicros,
        targetStopPriceMicros,
        currentMarketPriceMicros: input.currentMarketPriceMicros,
        keepExistingStopActive: true,
        evaluateImmediateProtectiveExit: true,
      } satisfies BreakevenRatchetPlan
    }

    const replaceInput: StopLegReplaceRequestInput = {
      brokerOrderId: input.brokerOrderId,
      symbol: input.symbol,
      side: input.side,
      currentStopPriceMicros: input.currentStopPriceMicros,
      stopPriceMicros: targetStopPriceMicros,
      ...(input.takeProfitLimitPriceMicros === undefined
        ? {}
        : { takeProfitLimitPriceMicros: input.takeProfitLimitPriceMicros }),
      limitSlippageBps: input.limitSlippageBps,
      currentClientOrderId: input.currentClientOrderId,
      ...(input.existingClientOrderIds === undefined ? {} : { existingClientOrderIds: input.existingClientOrderIds }),
      ...(input.ratchetKey === undefined ? {} : { ratchetKey: input.ratchetKey }),
    }

    const request = yield* buildAtomicStopReplaceRequest(replaceInput).pipe(
      Result.mapError(
        (cause) =>
          new BreakevenRatchetError({
            reason: 'REPLACE_REQUEST_BUILD_FAILED',
            message: cause.message,
            ...(cause.field === undefined ? {} : { field: cause.field }),
          }),
      ),
    )

    return {
      _tag: 'Replace',
      currentStopPriceMicros: input.currentStopPriceMicros,
      targetStopPriceMicros,
      replaceInput,
      request,
    } satisfies BreakevenRatchetPlan
  })

export const classifyBreakevenRatchetReplaceFailure = (
  plan: Extract<BreakevenRatchetPlan, { readonly _tag: 'Replace' }>,
  error: ReplaceOrderError,
): Result.Result<BreakevenRatchetExecutionOutcome, ReplaceOrderError> => {
  if (error.kind === ReplaceOrderErrorKind.RetraceOrUnreplaceable) {
    const detail = error.httpFailure?.detail
    if (detail === 'STOP_CROSSED_MARKET') {
      return Result.succeed({
        _tag: 'RetraceExitCheckRequired',
        source: 'BROKER_422_STOP_CROSSED_MARKET',
        currentStopPriceMicros: plan.currentStopPriceMicros,
        targetStopPriceMicros: plan.targetStopPriceMicros,
        existingStopPreserved: true,
        evaluateImmediateProtectiveExit: true,
        brokerError: error,
      })
    }
    if (detail === 'ORDER_ALREADY_FILLED' || detail === 'ORDER_UNREPLACEABLE') {
      return Result.succeed({
        _tag: 'ReconcileRequired',
        reason: detail,
        currentStopPriceMicros: plan.currentStopPriceMicros,
        targetStopPriceMicros: plan.targetStopPriceMicros,
        existingStopPreserved: false,
        requiresBrokerReconciliation: true,
        brokerError: error,
      })
    }
    return Result.fail(error)
  }

  if (error.kind === ReplaceOrderErrorKind.Timeout) {
    return Result.succeed({
      _tag: 'DeferredRetryable',
      reason: 'TIMEOUT',
      currentStopPriceMicros: plan.currentStopPriceMicros,
      targetStopPriceMicros: plan.targetStopPriceMicros,
      existingStopPreserved: false,
      requiresStateReadback: true,
      brokerError: error,
    })
  }

  if (error.kind === ReplaceOrderErrorKind.RetryableTransport) {
    const detail = error.httpFailure?.detail
    if (detail === 'RATE_LIMITED') {
      return Result.succeed({
        _tag: 'DeferredRetryable',
        reason: 'RATE_LIMITED',
        currentStopPriceMicros: plan.currentStopPriceMicros,
        targetStopPriceMicros: plan.targetStopPriceMicros,
        existingStopPreserved: true,
        requiresStateReadback: false,
        ...(error.retryNotBefore === undefined ? {} : { retryNotBefore: error.retryNotBefore }),
        brokerError: error,
      })
    }
    if (detail === 'BROKER_SERVER_ERROR') {
      return Result.succeed({
        _tag: 'DeferredRetryable',
        reason: 'BROKER_SERVER_ERROR',
        currentStopPriceMicros: plan.currentStopPriceMicros,
        targetStopPriceMicros: plan.targetStopPriceMicros,
        existingStopPreserved: false,
        requiresStateReadback: true,
        brokerError: error,
      })
    }
    return Result.succeed({
      _tag: 'DeferredRetryable',
      reason: 'TRANSPORT_ERROR',
      currentStopPriceMicros: plan.currentStopPriceMicros,
      targetStopPriceMicros: plan.targetStopPriceMicros,
      existingStopPreserved: false,
      requiresStateReadback: true,
      brokerError: error,
    })
  }

  // FatalContract (403/401/400/404/non-retrace 422), InvalidRequest, InvalidResponse,
  // ReadbackFailed, and LineageVerificationFailed (broken replaced_by / OCO linkage)
  // always fail closed on the Effect error channel.
  return Result.fail(error)
}

export const executeCausalBreakevenStopRatchet = (
  input: ExecuteBreakevenRatchetInput,
  replaceStopOrder: StopOrderReplacer,
): Effect.Effect<BreakevenRatchetExecutionOutcome, BreakevenRatchetError | ReplaceOrderError> =>
  Effect.gen(function* () {
    const plan = yield* Effect.fromResult(planCausalBreakevenStopRatchet(input))
    if (plan._tag === 'Hold') {
      return {
        _tag: 'Held',
        reason: plan.reason,
        currentStopPriceMicros: plan.currentStopPriceMicros,
        targetStopPriceMicros: plan.targetStopPriceMicros,
        existingStopPreserved: true,
      } satisfies BreakevenRatchetExecutionOutcome
    }
    if (plan._tag === 'RetraceRequiresExitCheck') {
      return {
        _tag: 'RetraceExitCheckRequired',
        source: 'PREFLIGHT_MARKET_CHECK',
        currentStopPriceMicros: plan.currentStopPriceMicros,
        targetStopPriceMicros: plan.targetStopPriceMicros,
        currentMarketPriceMicros: plan.currentMarketPriceMicros,
        existingStopPreserved: true,
        evaluateImmediateProtectiveExit: true,
      } satisfies BreakevenRatchetExecutionOutcome
    }

    const replaceResult = yield* replaceStopOrder({
      request: plan.replaceInput,
      ...(input.expectedQuantityAtoms === undefined ? {} : { expectedQuantityAtoms: input.expectedQuantityAtoms }),
      ...(input.parentBrokerOrderId === undefined ? {} : { parentBrokerOrderId: input.parentBrokerOrderId }),
      ...(input.priorTakeProfitLeg === undefined ? {} : { priorTakeProfitLeg: input.priorTakeProfitLeg }),
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    }).pipe(Effect.result)

    if (Result.isSuccess(replaceResult)) {
      const receipt = replaceResult.success
      return {
        _tag: 'Replaced',
        receipt,
        priorStopPriceMicros: receipt.lineage.priorStopPriceMicros,
        newStopPriceMicros: receipt.lineage.stopPriceMicros,
        newStopLimitPriceMicros: receipt.lineage.stopLimitPriceMicros,
        existingStopPreserved: false,
      } satisfies BreakevenRatchetExecutionOutcome
    }

    return yield* Effect.fromResult(classifyBreakevenRatchetReplaceFailure(plan, replaceResult.failure))
  })
