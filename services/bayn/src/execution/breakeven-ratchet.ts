import { isDeepStrictEqual } from 'node:util'
import { Data, Effect, Result, Schema } from 'effect'

import { be30ProtectionMatches, reproduceBe30Plan, type Be30Command } from './be30'
import {
  ReplaceOrderError,
  ReplaceOrderErrorKind,
  type ReplaceOrderReceipt,
  type ReplaceStopOrderInput,
} from '../broker/alpaca/client'
import { PositionSide, U128_MAX, type Order } from '../broker/alpaca/model'
import { alpacaOrderStatusToContract, alpacaOrderTypeToContract } from '../broker/alpaca/wire-adapters'
import {
  verifyProtectionGroup,
  verifyRatchetedProtectionGroup,
  ProtectionGroupLineageError,
  type ExpectedProtectionGroup,
  type RatchetedStopLineage,
  type RatchetedStopLineageStep,
  type VerifiedRatchetedProtectionGroup,
} from '../broker/alpaca/protection-group'
import {
  buildAtomicStopReplaceRequest,
  deriveStopReplaceClientOrderId,
  isActiveWorkingOrderStatus,
  microsToAlpacaDecimal,
  type AtomicStopReplaceRequest,
  type StopLegReplaceRequestInput,
} from '../broker/alpaca/replace-order'
import { canonicalHashV1Result } from '../hash'
import { instrumentMarket, MarketKind } from '../instruments'
import {
  computeCausalRatchetedStopMicros,
  type JevProfitabilityPolicy,
  type JevProfitabilitySide,
} from '../jev/profitability-policy'
import { compareIntradayInstants, intradayAgeNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import { UtcSourceTimestampSchema } from '../schemas'
import { isBracketProtection, isEquityShortProtection, isStopProtection, OrderStatus, OrderType } from './contracts'
import {
  defaultAdaptiveStopCollarPolicy,
  deriveAdaptiveStopLimitCollar,
  type AdaptiveStopCollarContext,
  type AdaptiveStopCollarPolicy,
} from './exit-pricing'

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
  | 'LINEAGE_VERIFICATION_FAILED'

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
  readonly adaptiveStopCollar?: AdaptiveStopCollarContext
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

    let limitSlippageBps = input.limitSlippageBps
    const replaceInputBase: StopLegReplaceRequestInput = {
      brokerOrderId: input.brokerOrderId,
      symbol: input.symbol,
      side: input.side,
      currentStopPriceMicros: input.currentStopPriceMicros,
      stopPriceMicros: targetStopPriceMicros,
      ...(input.takeProfitLimitPriceMicros === undefined
        ? {}
        : { takeProfitLimitPriceMicros: input.takeProfitLimitPriceMicros }),
      limitSlippageBps,
      currentClientOrderId: input.currentClientOrderId,
      ...(input.existingClientOrderIds === undefined ? {} : { existingClientOrderIds: input.existingClientOrderIds }),
      ...(input.ratchetKey === undefined ? {} : { ratchetKey: input.ratchetKey }),
    }

    const baseRequest = yield* buildAtomicStopReplaceRequest(replaceInputBase).pipe(
      Result.mapError(
        (cause) =>
          new BreakevenRatchetError({
            reason: 'REPLACE_REQUEST_BUILD_FAILED',
            message: cause.message,
            ...(cause.field === undefined ? {} : { field: cause.field }),
          }),
      ),
    )

    let replaceInput: StopLegReplaceRequestInput = replaceInputBase
    let request: AtomicStopReplaceRequest = baseRequest

    if (input.adaptiveStopCollar !== undefined) {
      const collar = yield* deriveAdaptiveStopLimitCollar(
        {
          symbol: input.symbol,
          positionSide: toProfitabilitySide(input.side),
          stopPriceMicros: baseRequest.stopPriceMicros,
          priorBarRangeBps: input.adaptiveStopCollar.priorBarRangeBps,
          displayedSpreadBps: input.adaptiveStopCollar.displayedSpreadBps,
        },
        input.adaptiveStopCollar.policy ?? defaultAdaptiveStopCollarPolicy,
      ).pipe(
        Result.mapError(
          (cause) =>
            new BreakevenRatchetError({
              reason: 'REPLACE_REQUEST_BUILD_FAILED',
              message: `adaptive stop collar failed: ${cause.message}`,
              field: 'adaptiveStopCollar',
            }),
        ),
      )
      limitSlippageBps = collar.effectiveCollarBps
      const stopLimitPriceMicros = collar.stopLimitPriceMicros
      if (
        stopLimitPriceMicros <= 0n ||
        stopLimitPriceMicros > U128_MAX ||
        (long ? stopLimitPriceMicros > baseRequest.stopPriceMicros : stopLimitPriceMicros < baseRequest.stopPriceMicros)
      ) {
        return yield* failPlan(
          'REPLACE_REQUEST_BUILD_FAILED',
          long
            ? 'adaptive long stop-limit floor must be positive and at or below stopPriceMicros'
            : 'adaptive short stop-limit cap must be positive and at or above stopPriceMicros',
          'adaptiveStopCollar',
        )
      }
      const clientOrderId = yield* deriveStopReplaceClientOrderId({
        brokerOrderId: baseRequest.brokerOrderId,
        symbol: baseRequest.symbol,
        side: baseRequest.positionSide,
        stopPriceMicros: baseRequest.stopPriceMicros,
        stopLimitPriceMicros,
        ...(input.ratchetKey === undefined ? {} : { ratchetKey: input.ratchetKey }),
      }).pipe(
        Result.mapError(
          (cause) =>
            new BreakevenRatchetError({
              reason: 'REPLACE_REQUEST_BUILD_FAILED',
              message: cause.message,
              ...(cause.field === undefined ? {} : { field: cause.field }),
            }),
        ),
      )
      if (
        clientOrderId === input.currentClientOrderId ||
        input.existingClientOrderIds?.includes(clientOrderId) === true
      ) {
        return yield* failPlan(
          'REPLACE_REQUEST_BUILD_FAILED',
          'derived adaptive stop replacement client_order_id collides with an existing order',
          'client_order_id',
        )
      }
      const body = {
        stop_price: microsToAlpacaDecimal(baseRequest.stopPriceMicros),
        limit_price: microsToAlpacaDecimal(stopLimitPriceMicros),
        client_order_id: clientOrderId,
      }
      const requestHash = yield* canonicalHashV1Result({
        method: 'PATCH' as const,
        path: baseRequest.path,
        body,
      }).pipe(
        Result.mapError(
          () =>
            new BreakevenRatchetError({
              reason: 'REPLACE_REQUEST_BUILD_FAILED',
              message: 'adaptive stop replacement request cannot be canonically hashed',
              field: 'requestHash',
            }),
        ),
      )
      replaceInput = { ...replaceInputBase, limitSlippageBps }
      request = {
        ...baseRequest,
        stopLimitPriceMicros,
        clientOrderId,
        body,
        requestHash,
      }
    }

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
    return yield* executeBreakevenPlan(plan, input, replaceStopOrder)
  })

const executeBreakevenPlan = (
  plan: BreakevenRatchetPlan,
  input: Pick<
    ExecuteBreakevenRatchetInput,
    'expectedQuantityAtoms' | 'parentBrokerOrderId' | 'priorTakeProfitLeg' | 'timeoutMs'
  >,
  replaceStopOrder: StopOrderReplacer,
) =>
  Effect.gen(function* () {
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

const isValidUtcSourceTimestamp = Schema.is(UtcSourceTimestampSchema)

const parsePositiveMicrosString = (value: string | undefined): bigint | undefined => {
  if (value === undefined || !/^[1-9][0-9]*$/.test(value)) return undefined
  const parsed = BigInt(value)
  return parsed > 0n && parsed <= U128_MAX ? parsed : undefined
}

export interface BreakevenRatchetExecutionConfig {
  readonly enabled: boolean
  readonly policy: CausalRatchetPolicy
  readonly limitSlippageBps: number
  readonly maxQuoteAgeMs: number
  readonly adaptiveStopCollarPolicy?: AdaptiveStopCollarPolicy
}

/** Default v45 behavior: atomic breakeven stop-ratchet is explicitly opt-in and disabled by default. */
export const disabledBreakevenRatchetConfig: BreakevenRatchetExecutionConfig = Object.freeze({
  enabled: false,
  policy: Object.freeze({
    breakevenRatchet: Object.freeze({ mode: 'disabled' as const }),
    trailingStop: Object.freeze({ mode: 'disabled' as const }),
  }),
  limitSlippageBps: 5,
  maxQuoteAgeMs: 10_000,
})

/** Opt-in v46 breakeven stop-ratchet preset: tightens stop to entry breakeven once >= +15 bps causal MFE is observed. */
export const v46OptInBreakevenRatchet15BpsConfig: BreakevenRatchetExecutionConfig = Object.freeze({
  enabled: true,
  policy: Object.freeze({
    breakevenRatchet: Object.freeze({
      mode: 'entry_breakeven' as const,
      activateFavorableBps: 15,
      offsetBps: 0,
    }),
    trailingStop: Object.freeze({ mode: 'disabled' as const }),
  }),
  limitSlippageBps: 5,
  maxQuoteAgeMs: 10_000,
})

export interface CompletedBarExtrema {
  readonly barEndAt: string
  readonly highPriceMicros: bigint
  readonly lowPriceMicros: bigint
}

/**
 * Computes strictly causal peak favorable price from completed bars whose end instant falls
 * strictly after `entryOccurredAt` and at or before `observedAt`. Never peeks into incomplete/future bars.
 */
export const computeCausalPeakFavorablePriceMicros = (input: {
  readonly side: PositionSide
  readonly entryPriceMicros: bigint
  readonly entryOccurredAt: string
  readonly observedAt: string
  readonly completedBars: readonly CompletedBarExtrema[]
}): Result.Result<bigint, BreakevenRatchetError> => {
  if (!isPositiveMicros(input.entryPriceMicros)) {
    return failPlan('INVALID_PRICE', 'entryPriceMicros must be positive u128 micros', 'entryPriceMicros')
  }
  if (!isValidUtcSourceTimestamp(input.entryOccurredAt) || !isValidUtcSourceTimestamp(input.observedAt)) {
    return failPlan('INVALID_POLICY', 'entryOccurredAt and observedAt must be canonical UTC timestamps')
  }
  let peak = input.entryPriceMicros
  const long = input.side === PositionSide.Long
  for (const bar of input.completedBars) {
    if (!isValidUtcSourceTimestamp(bar.barEndAt)) {
      return failPlan('INVALID_POLICY', 'completed bar barEndAt must be a canonical UTC timestamp')
    }
    if (
      !isPositiveMicros(bar.highPriceMicros) ||
      !isPositiveMicros(bar.lowPriceMicros) ||
      bar.highPriceMicros < bar.lowPriceMicros
    ) {
      return failPlan('INVALID_PRICE', 'completed bar high/low micros must be positive and ordered')
    }
    if (
      compareIntradayInstants(bar.barEndAt, input.entryOccurredAt) <= 0 ||
      compareIntradayInstants(bar.barEndAt, input.observedAt) > 0
    ) {
      continue
    }
    if (long) {
      if (bar.highPriceMicros > peak) peak = bar.highPriceMicros
    } else if (bar.lowPriceMicros < peak) {
      peak = bar.lowPriceMicros
    }
  }
  return Result.succeed(peak)
}

export interface BreakevenRatchetQuoteObservation {
  readonly bidPriceMicros: bigint
  readonly askPriceMicros: bigint
  readonly eventAt: string
  readonly ingestedAt?: string
}

export type ProtectionGroupRatchetAbortReason =
  | 'OPT_IN_DISABLED'
  | 'EXIT_PENDING'
  | 'AMBIGUOUS_PROTECTION_STATE'
  | 'POSITION_FLAT_OR_REVERSED'
  | 'PARTIAL_FILL_PRESENT'
  | 'UNVERIFIED_PROTECTION_GROUP'
  | 'ALREADY_REPLACED_STOP_LEG'
  | 'STALE_OR_INVALID_QUOTE'

export interface ExecuteProtectionGroupRatchetInput {
  readonly be30?: Be30Command
  readonly config?: BreakevenRatchetExecutionConfig
  readonly parent: Order
  readonly expectedGroup: Omit<ExpectedProtectionGroup, 'ratchetedStopLineage'>
  readonly priorLineage?: RatchetedStopLineage
  readonly replacedStopBrokerOrderIds?: ReadonlySet<string>
  readonly positionQuantityAtoms: bigint
  readonly entryPriceMicros: bigint
  readonly peakFavorablePriceMicros: bigint
  readonly marketQuote?: BreakevenRatchetQuoteObservation
  readonly observedAt: string
  readonly openSymbolStopOrderCount?: number
  readonly exitPending?: boolean
  readonly ratchetKey?: string
  readonly timeoutMs?: number
  readonly priorBarRangeBps?: number
}

export type ProtectionGroupRatchetOutcome =
  | {
      readonly _tag: 'Aborted'
      readonly reason: ProtectionGroupRatchetAbortReason
      readonly message: string
      readonly existingStopPreserved: true
    }
  | Extract<
      BreakevenRatchetExecutionOutcome,
      { readonly _tag: 'Held' | 'RetraceExitCheckRequired' | 'ReconcileRequired' | 'DeferredRetryable' }
    >
  | (Extract<BreakevenRatchetExecutionOutcome, { readonly _tag: 'Replaced' }> & {
      readonly updatedLineage: RatchetedStopLineage
      readonly verifiedGroup: VerifiedRatchetedProtectionGroup
    })

export const abortRatchet = (
  reason: ProtectionGroupRatchetAbortReason,
  message: string,
): ProtectionGroupRatchetOutcome => ({
  _tag: 'Aborted',
  reason,
  message,
  existingStopPreserved: true,
})

const hasFreshValidQuote = (
  quote: BreakevenRatchetQuoteObservation | undefined,
  observedAt: string,
  maxQuoteAgeMs: number,
): quote is BreakevenRatchetQuoteObservation => {
  if (
    quote === undefined ||
    !Number.isSafeInteger(maxQuoteAgeMs) ||
    maxQuoteAgeMs <= 0 ||
    !isValidUtcSourceTimestamp(observedAt) ||
    !isValidUtcSourceTimestamp(quote.eventAt) ||
    !isPositiveMicros(quote.bidPriceMicros) ||
    !isPositiveMicros(quote.askPriceMicros) ||
    quote.bidPriceMicros > quote.askPriceMicros
  ) {
    return false
  }
  const ageNanos = intradayAgeNanos(observedAt, quote.eventAt)
  if (ageNanos < 0n || ageNanos > millisecondsAsNanos(maxQuoteAgeMs)) return false
  if (quote.ingestedAt !== undefined) {
    if (!isValidUtcSourceTimestamp(quote.ingestedAt)) return false
    if (compareIntradayInstants(quote.ingestedAt, observedAt) > 0) return false
    if (compareIntradayInstants(quote.ingestedAt, quote.eventAt) < 0) return false
  }
  return true
}

const collectExistingClientOrderIds = (
  parent: Order,
  profitLeg: Order,
  activeStopLeg: Order,
  priorLineage: RatchetedStopLineage | undefined,
): readonly string[] => {
  const seen = new Set<string>()
  const add = (id: string) => {
    if (id !== activeStopLeg.clientOrderId) seen.add(id)
  }
  add(parent.clientOrderId)
  add(profitLeg.clientOrderId)
  for (const step of priorLineage?.steps ?? []) {
    add(step.priorStop.clientOrderId)
    add(step.replacementStop.clientOrderId)
  }
  return [...seen]
}

const buildPostReplaceParentOrder = (
  parent: Order,
  bracket: boolean,
  activeStopBrokerOrderId: string,
  receipt: ReplaceOrderReceipt,
): Order => {
  const legs = (parent.legs ?? []).map((leg) => {
    if (leg.brokerOrderId === activeStopBrokerOrderId) return receipt.replacementStop
    if (bracket && receipt.takeProfitLeg !== undefined && leg.brokerOrderId === receipt.takeProfitLeg.brokerOrderId) {
      return receipt.takeProfitLeg
    }
    return leg
  })
  if (!bracket && receipt.takeProfitLeg !== undefined && receipt.takeProfitLeg.brokerOrderId === parent.brokerOrderId) {
    return { ...receipt.takeProfitLeg, legs }
  }
  return { ...parent, legs }
}

/**
 * Live protection-cycle atomic breakeven stop-ratchet executor.
 * Emits `PATCH /v2/orders/{id}` ONLY when:
 * 1. Explicit opt-in ratchet config is enabled.
 * 2. No exit is pending and protection ownership is unambiguous (single active stop leg in a verified bracket/OCO group).
 * 3. The open position matches the full entry quantity with zero partial fills on entry, stop, or take-profit legs.
 * 4. The active stop leg is verified via `protection-group.ts` and has never already been replaced.
 * 5. A fresh, uncrossed, non-future market quote is available for pre-flight retrace detection.
 * Any ambiguity, partial fill, stale quote, or verification failure aborts safely with the existing stop preserved.
 */
export const executeProtectionGroupBreakevenRatchet = (
  input: ExecuteProtectionGroupRatchetInput,
  replaceStopOrder: StopOrderReplacer,
): Effect.Effect<ProtectionGroupRatchetOutcome, BreakevenRatchetError | ReplaceOrderError> =>
  Effect.gen(function* () {
    const { config, parent, expectedGroup, priorLineage, replacedStopBrokerOrderIds } = input
    if (config === undefined || !config.enabled) {
      return abortRatchet('OPT_IN_DISABLED', 'atomic breakeven stop ratchet is disabled (opt-in required)')
    }
    if (input.exitPending === true) {
      return abortRatchet('EXIT_PENDING', 'position exit is already pending; existing stop preserved')
    }
    if (input.openSymbolStopOrderCount !== undefined && input.openSymbolStopOrderCount !== 1) {
      return abortRatchet(
        'AMBIGUOUS_PROTECTION_STATE',
        `expected exactly 1 open stop order for ${expectedGroup.symbol}, observed ${input.openSymbolStopOrderCount}`,
      )
    }
    if (isStopProtection(expectedGroup.protection)) {
      return abortRatchet(
        'AMBIGUOUS_PROTECTION_STATE',
        'standalone stop protection has no verified bracket or OCO protection group',
      )
    }

    const short = isEquityShortProtection(expectedGroup.protection)
    const side = short ? PositionSide.Short : PositionSide.Long
    const bracket = isBracketProtection(expectedGroup.protection)

    if (short ? input.positionQuantityAtoms >= 0n : input.positionQuantityAtoms <= 0n) {
      return abortRatchet(
        'POSITION_FLAT_OR_REVERSED',
        `open position quantity ${input.positionQuantityAtoms.toString()} does not match expected ${side} exposure`,
      )
    }

    const expectedQty = parsePositiveMicrosString(expectedGroup.quantityAtoms)
    if (expectedQty === undefined) {
      return abortRatchet('UNVERIFIED_PROTECTION_GROUP', 'expected protection group quantityAtoms is invalid')
    }

    const legs = parent.legs ?? []
    const observedStopLegs = legs.filter((leg) => alpacaOrderTypeToContract(leg.orderType) === OrderType.StopLimit)
    const observedStopLeg = observedStopLegs[0]
    const observedProfitLeg = bracket
      ? legs.find((leg) => alpacaOrderTypeToContract(leg.orderType) === OrderType.Limit)
      : parent
    const alreadyReplacedStop = observedStopLegs.find(
      (leg) =>
        alpacaOrderStatusToContract(leg.status) === OrderStatus.Replaced ||
        leg.replacedBy !== undefined ||
        leg.replacedAt !== undefined ||
        replacedStopBrokerOrderIds?.has(leg.brokerOrderId) === true ||
        priorLineage?.steps.some((step) => step.priorStop.brokerOrderId === leg.brokerOrderId) === true,
    )
    if (alreadyReplacedStop !== undefined) {
      return abortRatchet(
        'ALREADY_REPLACED_STOP_LEG',
        `stop leg ${alreadyReplacedStop.brokerOrderId} has already been replaced and cannot be re-ratcheted`,
      )
    }

    let activeStopLeg: Order
    let profitLeg: Order
    if (priorLineage !== undefined && priorLineage.steps.length > 0) {
      const verified = verifyRatchetedProtectionGroup(parent, expectedGroup, priorLineage)
      if (Result.isFailure(verified)) {
        return abortRatchet('UNVERIFIED_PROTECTION_GROUP', verified.failure.message)
      }
      activeStopLeg = verified.success.activeStopLeg
      profitLeg = verified.success.profitLeg
    } else {
      const verified = verifyProtectionGroup(parent, expectedGroup)
      if (Result.isFailure(verified) || observedStopLeg === undefined || observedProfitLeg === undefined) {
        return abortRatchet(
          'UNVERIFIED_PROTECTION_GROUP',
          Result.isFailure(verified)
            ? verified.failure
            : 'verified protection group is missing stop or take-profit leg',
        )
      }
      activeStopLeg = observedStopLeg
      profitLeg = observedProfitLeg
    }

    const absPositionQty = input.positionQuantityAtoms < 0n ? -input.positionQuantityAtoms : input.positionQuantityAtoms
    if (
      (bracket &&
        (alpacaOrderStatusToContract(parent.status) !== OrderStatus.Filled ||
          parent.filledQuantityAtoms !== expectedGroup.quantityAtoms)) ||
      absPositionQty !== expectedQty ||
      activeStopLeg.quantityAtoms !== expectedGroup.quantityAtoms ||
      activeStopLeg.filledQuantityAtoms !== '0' ||
      profitLeg.quantityAtoms !== expectedGroup.quantityAtoms ||
      profitLeg.filledQuantityAtoms !== '0'
    ) {
      return abortRatchet(
        'PARTIAL_FILL_PRESENT',
        'partial fill or position-to-protection quantity mismatch detected; existing stop preserved',
      )
    }

    if (!isActiveWorkingOrderStatus(activeStopLeg.status) || !isActiveWorkingOrderStatus(profitLeg.status)) {
      return abortRatchet(
        'UNVERIFIED_PROTECTION_GROUP',
        'both protection legs must still be working before replacement',
      )
    }

    if (!hasFreshValidQuote(input.marketQuote, input.observedAt, config.maxQuoteAgeMs)) {
      return abortRatchet(
        'STALE_OR_INVALID_QUOTE',
        'fresh, uncrossed, non-future market quote is required before atomic stop replacement',
      )
    }

    const initialStopPriceMicros = parsePositiveMicrosString(expectedGroup.protection.stopPriceMicros)
    const currentStopPriceMicros = parsePositiveMicrosString(activeStopLeg.stopPriceMicros)
    const takeProfitLimitPriceMicros = parsePositiveMicrosString(profitLeg.limitPriceMicros)
    if (
      initialStopPriceMicros === undefined ||
      currentStopPriceMicros === undefined ||
      takeProfitLimitPriceMicros === undefined
    ) {
      return abortRatchet('UNVERIFIED_PROTECTION_GROUP', 'verified protection group prices are outside positive micros')
    }

    const existingClientOrderIds = collectExistingClientOrderIds(parent, profitLeg, activeStopLeg, priorLineage)
    const currentMarketPriceMicros = short ? input.marketQuote.askPriceMicros : input.marketQuote.bidPriceMicros
    const adaptiveStopCollar: AdaptiveStopCollarContext | undefined =
      config.adaptiveStopCollarPolicy !== undefined && input.priorBarRangeBps !== undefined
        ? (() => {
            const twiceMid = input.marketQuote.bidPriceMicros + input.marketQuote.askPriceMicros
            const spreadBpsBig =
              (2n * (input.marketQuote.askPriceMicros - input.marketQuote.bidPriceMicros) * 10_000n) / twiceMid
            const displayedSpreadBps = Number(spreadBpsBig > 10_000n ? 10_000n : spreadBpsBig)
            return {
              policy: config.adaptiveStopCollarPolicy,
              priorBarRangeBps: input.priorBarRangeBps,
              displayedSpreadBps,
            }
          })()
        : undefined

    const execution: ExecuteBreakevenRatchetInput = {
      brokerOrderId: activeStopLeg.brokerOrderId,
      currentClientOrderId: activeStopLeg.clientOrderId,
      ...(existingClientOrderIds.length === 0 ? {} : { existingClientOrderIds }),
      symbol: expectedGroup.symbol,
      side,
      entryPriceMicros: input.entryPriceMicros,
      initialStopPriceMicros,
      currentStopPriceMicros,
      peakFavorablePriceMicros: input.peakFavorablePriceMicros,
      currentMarketPriceMicros,
      takeProfitLimitPriceMicros,
      limitSlippageBps: config.limitSlippageBps,
      policy: config.policy,
      expectedQuantityAtoms: expectedGroup.quantityAtoms,
      parentBrokerOrderId: parent.brokerOrderId,
      priorTakeProfitLeg: profitLeg,
      ...(adaptiveStopCollar === undefined ? {} : { adaptiveStopCollar }),
      ...(input.ratchetKey === undefined ? {} : { ratchetKey: input.ratchetKey }),
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    }
    let outcome: BreakevenRatchetExecutionOutcome
    if (input.be30 === undefined) {
      outcome = yield* executeCausalBreakevenStopRatchet(execution, replaceStopOrder)
    } else {
      const reproduced = reproduceBe30Plan(input.be30)
      if (
        Result.isFailure(reproduced) ||
        !be30ProtectionMatches(input.be30, reproduced.success.snapshot, parent, activeStopLeg, profitLeg) ||
        reproduced.success.plan.request.positionSide !== side ||
        reproduced.success.snapshot.entry.priceMicros !== input.entryPriceMicros ||
        reproduced.success.snapshot.completedBarMfe?.peakPriceMicros !== input.peakFavorablePriceMicros ||
        reproduced.success.snapshot.quote.observedAt !== input.marketQuote.eventAt ||
        reproduced.success.snapshot.quote.askMicros !== input.marketQuote.askPriceMicros ||
        reproduced.success.snapshot.quote.bidMicros !== input.marketQuote.bidPriceMicros ||
        input.observedAt < reproduced.success.snapshot.asOf ||
        input.observedAt >= input.be30.validUntil
      )
        return abortRatchet(
          'UNVERIFIED_PROTECTION_GROUP',
          'BE30 command differs from the verified working group or quote',
        )
      outcome = yield* executeBreakevenPlan(reproduced.success.plan, execution, replaceStopOrder)
    }

    if (outcome._tag !== 'Replaced') return outcome

    const newStep: RatchetedStopLineageStep = {
      request: outcome.receipt.request,
      priorStop: outcome.receipt.priorStop,
      replacementStop: outcome.receipt.replacementStop,
      ...(outcome.receipt.takeProfitLeg === undefined ? {} : { takeProfitLeg: outcome.receipt.takeProfitLeg }),
      priorTakeProfitLeg: profitLeg,
    }
    const updatedLineage: RatchetedStopLineage = {
      steps: [...(priorLineage?.steps ?? []), newStep],
    }
    const updatedParent = buildPostReplaceParentOrder(parent, bracket, activeStopLeg.brokerOrderId, outcome.receipt)
    const verifiedGroup = yield* Effect.fromResult(
      verifyRatchetedProtectionGroup(updatedParent, expectedGroup, updatedLineage),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new BreakevenRatchetError({
            reason: 'LINEAGE_VERIFICATION_FAILED',
            message: cause.message,
          }),
      ),
    )

    return {
      ...outcome,
      updatedLineage,
      verifiedGroup,
    } satisfies ProtectionGroupRatchetOutcome
  })

export interface RatchetedStopLineageTracker {
  readonly recordReplacement: (parentBrokerOrderId: string, step: RatchetedStopLineageStep) => RatchetedStopLineage
  readonly lineageFor: (parentBrokerOrderId: string) => RatchetedStopLineage | undefined
  readonly replacedStopIds: () => ReadonlySet<string>
  readonly lineagesByParent: () => ReadonlyMap<string, RatchetedStopLineage>
  readonly verifyGroup: (
    parent: Order,
    expected: Omit<ExpectedProtectionGroup, 'ratchetedStopLineage'>,
  ) => Result.Result<VerifiedRatchetedProtectionGroup | null, ProtectionGroupLineageError>
}

/**
 * Tracks audited `replaced_by` stop-leg replacement lineages across reconciliation ticks keyed by
 * protection parent brokerOrderId so replaced legs are never re-ratcheted and every tick re-verifies
 * the full replacement chain fail-closed via `protection-group.ts`.
 */
export const makeRatchetedStopLineageTracker = (): RatchetedStopLineageTracker => {
  const byParent = new Map<string, RatchetedStopLineage>()
  const replacedStopIds = new Set<string>()

  return {
    recordReplacement: (parentBrokerOrderId, step) => {
      const prior = byParent.get(parentBrokerOrderId)
      // Only an identical receipt is a replay. Conflicting links must still fail group verification.
      if (prior !== undefined && prior.steps.some((recorded) => isDeepStrictEqual(recorded, step))) return prior
      const next: RatchetedStopLineage = { steps: [...(prior?.steps ?? []), step] }
      byParent.set(parentBrokerOrderId, next)
      replacedStopIds.add(step.priorStop.brokerOrderId)
      return next
    },
    lineageFor: (parentBrokerOrderId) => byParent.get(parentBrokerOrderId),
    replacedStopIds: () => new Set(replacedStopIds),
    lineagesByParent: () => new Map(byParent),
    verifyGroup: (parent, expected) => {
      const lineage = byParent.get(parent.brokerOrderId)
      if (lineage === undefined) {
        return verifyProtectionGroup(parent, expected).pipe(
          Result.map(() => null),
          Result.mapError(
            (message) =>
              new ProtectionGroupLineageError({
                reason: 'INVALID_GROUP_STRUCTURE',
                message,
              }),
          ),
        )
      }
      return verifyRatchetedProtectionGroup(parent, expected, lineage)
    },
  }
}
