import { Data, Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../../hash'
import { instrumentMarket, MarketKind } from '../../instruments'
import { StrictNonEmptyStringSchema, SymbolSchema } from '../../schemas'
import { quantizeInstrumentPriceMicros } from '../alpaca-price'
import type { BrokerConnection } from '../connection'
import {
  OrderSide,
  OrderStatus,
  OrderType,
  PositionSide,
  U128_MAX,
  decodeErrorResponse,
  inputParseOptions,
  responseParseOptions,
  type Order,
} from './model'

export const stopLegReplaceClientOrderIdSchemaVersion = 'bayn.alpaca-stop-leg-replace-client-order-id.v1' as const

const BPS = 10_000n
const maxLimitSlippageBps = 5_000
const base64UrlAlphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

const PositiveMicrosBigIntSchema = Schema.BigInt.check(
  Schema.isGreaterThanBigInt(0n),
  Schema.isLessThanOrEqualToBigInt(U128_MAX),
)

const ReplaceBrokerOrderIdSchema = StrictNonEmptyStringSchema.check(Schema.isMaxLength(128))
const ReplaceClientOrderIdSchema = StrictNonEmptyStringSchema.check(Schema.isMaxLength(128))

const StopLegReplaceRequestBaseSchema = Schema.Struct({
  brokerOrderId: ReplaceBrokerOrderIdSchema,
  symbol: SymbolSchema,
  side: Schema.Enum(PositionSide),
  currentStopPriceMicros: PositiveMicrosBigIntSchema,
  stopPriceMicros: PositiveMicrosBigIntSchema,
  takeProfitLimitPriceMicros: Schema.optionalKey(PositiveMicrosBigIntSchema),
  limitSlippageBps: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: maxLimitSlippageBps })),
  currentClientOrderId: ReplaceClientOrderIdSchema,
  existingClientOrderIds: Schema.optionalKey(Schema.Array(ReplaceClientOrderIdSchema).check(Schema.isMaxLength(64))),
  ratchetKey: Schema.optionalKey(StrictNonEmptyStringSchema.check(Schema.isMaxLength(128))),
})

export type StopLegReplaceRequestInput = typeof StopLegReplaceRequestBaseSchema.Type

const stopLegReplaceContractIssues = (input: StopLegReplaceRequestInput): readonly Schema.FilterIssue[] => {
  const issues: Schema.FilterIssue[] = []
  const long = input.side === PositionSide.Long
  if (!long && instrumentMarket(input.symbol) === MarketKind.Crypto) {
    issues.push({ path: ['side'], issue: 'short protective stop replacement is only supported for equities' })
  }
  if (
    long ? input.stopPriceMicros < input.currentStopPriceMicros : input.stopPriceMicros > input.currentStopPriceMicros
  ) {
    issues.push({
      path: ['stopPriceMicros'],
      issue: long
        ? 'long protective stop must not loosen below currentStopPriceMicros'
        : 'short protective stop must not loosen above currentStopPriceMicros',
    })
  }
  if (input.takeProfitLimitPriceMicros !== undefined) {
    const tp = input.takeProfitLimitPriceMicros
    if (long ? input.currentStopPriceMicros >= tp : input.currentStopPriceMicros <= tp) {
      issues.push({
        path: ['currentStopPriceMicros'],
        issue: 'currentStopPriceMicros must stay strictly on the protective side of takeProfitLimitPriceMicros',
      })
    }
    if (long ? input.stopPriceMicros >= tp : input.stopPriceMicros <= tp) {
      issues.push({
        path: ['stopPriceMicros'],
        issue: 'stopPriceMicros must not cross or touch takeProfitLimitPriceMicros',
      })
    }
  }
  return issues
}

export const StopLegReplaceRequestSchema = StopLegReplaceRequestBaseSchema.check(
  Schema.makeFilter(stopLegReplaceContractIssues),
)
export type StopLegReplaceRequest = typeof StopLegReplaceRequestSchema.Type

export const decodeStopLegReplaceRequest = Schema.decodeUnknownResult(StopLegReplaceRequestSchema, inputParseOptions)

const decodeBaseRequest = Schema.decodeUnknownResult(StopLegReplaceRequestBaseSchema, inputParseOptions)
const decodeJsonUnknown = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown))
const LooseErrorMessageSchema = Schema.Struct({
  code: Schema.optionalKey(Schema.Union([StrictNonEmptyStringSchema, Schema.Int])),
  message: StrictNonEmptyStringSchema,
})
const decodeLooseErrorMessage = Schema.decodeUnknownResult(LooseErrorMessageSchema, responseParseOptions)

export type StopLegReplaceErrorReason =
  | 'INVALID_REQUEST'
  | 'UNSUPPORTED_MARKET_SIDE'
  | 'STOP_LOOSENS_PROTECTION'
  | 'STOP_CROSSES_TAKE_PROFIT'
  | 'INVALID_QUANTIZED_PRICE'
  | 'CLIENT_ORDER_ID_COLLISION'
  | 'CANONICAL_HASH_FAILED'

export class StopLegReplaceError extends Data.TaggedError('StopLegReplaceError')<{
  readonly reason: StopLegReplaceErrorReason
  readonly message: string
  readonly field?: string
}> {}

export interface AlpacaStopLegReplaceBody {
  readonly stop_price: string
  readonly limit_price: string
  readonly client_order_id: string
}

export interface AtomicStopReplaceRequest {
  readonly method: 'PATCH'
  readonly path: string
  readonly brokerOrderId: string
  readonly symbol: string
  readonly positionSide: PositionSide
  readonly orderSide: OrderSide
  readonly currentStopPriceMicros: bigint
  readonly stopPriceMicros: bigint
  readonly stopLimitPriceMicros: bigint
  readonly takeProfitLimitPriceMicros?: bigint
  readonly clientOrderId: string
  readonly body: AlpacaStopLegReplaceBody
  readonly requestHash: string
}

export type StopReplaceLineageErrorReason =
  | 'PRIOR_ORDER_MISMATCH'
  | 'PRIOR_ORDER_NOT_REPLACED'
  | 'BROKEN_REPLACED_BY_LINEAGE'
  | 'BROKEN_REPLACES_LINEAGE'
  | 'IDENTICAL_BROKER_ORDER_ID'
  | 'REPLACEMENT_NOT_ACTIVE'
  | 'ACCOUNT_OR_ASSET_MISMATCH'
  | 'SYMBOL_MISMATCH'
  | 'SIDE_MISMATCH'
  | 'ORDER_TYPE_MISMATCH'
  | 'EXECUTION_TERMS_MUTATED'
  | 'QUANTITY_MISMATCH'
  | 'CLIENT_ORDER_ID_MISMATCH'
  | 'PRICE_MISMATCH'
  | 'STOP_LOOSENS_PROTECTION'
  | 'STOP_CROSSES_TAKE_PROFIT'
  | 'BROKEN_OCO_LINKAGE'
  | 'MISSING_TAKE_PROFIT_LEG'
  | 'TAKE_PROFIT_LEG_MUTATED'

export class StopReplaceLineageError extends Data.TaggedError('StopReplaceLineageError')<{
  readonly reason: StopReplaceLineageErrorReason
  readonly message: string
  readonly field?: string
}> {}

export interface VerifyReplacedStopLineageInput {
  readonly request: AtomicStopReplaceRequest
  readonly priorStop: Order
  readonly replacementStop: Order
  readonly expectedQuantityAtoms?: string
  readonly takeProfitLeg?: Order
  readonly priorTakeProfitLeg?: Order
}

export interface VerifiedReplacedStopLineage {
  readonly priorBrokerOrderId: string
  readonly replacementBrokerOrderId: string
  readonly replacementClientOrderId: string
  readonly symbol: string
  readonly positionSide: PositionSide
  readonly orderSide: OrderSide
  readonly quantityAtoms: string
  readonly priorStopPriceMicros: bigint
  readonly stopPriceMicros: bigint
  readonly stopLimitPriceMicros: bigint
  readonly parentBrokerOrderId?: string
  readonly takeProfitBrokerOrderId?: string
  readonly takeProfitLimitPriceMicros?: bigint
}

export enum StopReplaceHttpRecoveryAction {
  RetraceOrUnreplaceable = 'RETRACE_OR_UNREPLACEABLE',
  RetryableTransport = 'RETRYABLE_TRANSPORT',
  FatalContract = 'FATAL_CONTRACT',
}

export type StopReplaceHttpFailureDetail =
  | 'STOP_CROSSED_MARKET'
  | 'ORDER_ALREADY_FILLED'
  | 'ORDER_UNREPLACEABLE'
  | 'RATE_LIMITED'
  | 'BROKER_SERVER_ERROR'
  | 'BAD_REQUEST'
  | 'AUTHENTICATION_FAILED'
  | 'FORBIDDEN'
  | 'ORDER_NOT_FOUND'
  | 'CONTRACT_VALIDATION_REJECTED'
  | 'UNEXPECTED_HTTP_STATUS'

export interface StopReplaceHttpFailureClassification {
  readonly action: StopReplaceHttpRecoveryAction
  readonly detail: StopReplaceHttpFailureDetail
  readonly status: number
  readonly retryable: boolean
  readonly message: string
  readonly brokerCode?: string
  readonly brokerMessage?: string
}

const base64UrlEncodeHex = (hex: string): string => {
  let encoded = ''
  for (let index = 0; index < hex.length; index += 6) {
    const first = Number.parseInt(hex.slice(index, index + 2), 16)
    const secondHex = hex.slice(index + 2, index + 4)
    const thirdHex = hex.slice(index + 4, index + 6)
    const second = secondHex === '' ? undefined : Number.parseInt(secondHex, 16)
    const third = thirdHex === '' ? undefined : Number.parseInt(thirdHex, 16)
    const firstChar = base64UrlAlphabet[first >> 2]
    const secondChar = base64UrlAlphabet[((first & 0b11) << 4) | ((second ?? 0) >> 4)]
    if (firstChar !== undefined) encoded += firstChar
    if (secondChar !== undefined) encoded += secondChar
    if (second === undefined) continue
    const thirdChar = base64UrlAlphabet[((second & 0b1111) << 2) | ((third ?? 0) >> 6)]
    if (thirdChar !== undefined) encoded += thirdChar
    if (third !== undefined) {
      const fourthChar = base64UrlAlphabet[third & 0b111111]
      if (fourthChar !== undefined) encoded += fourthChar
    }
  }
  return encoded
}

export const microsToAlpacaDecimal = (micros: bigint): string => {
  const whole = micros / 1_000_000n
  const fraction = (micros % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '')
  return fraction.length === 0 ? whole.toString() : `${whole.toString()}.${fraction}`
}

export const exitOrderSideForPosition = (side: PositionSide): OrderSide =>
  side === PositionSide.Long ? OrderSide.Sell : OrderSide.Buy

export const replaceOrderPath = (brokerOrderId: string): string => `/v2/orders/${encodeURIComponent(brokerOrderId)}`

export const replaceOrderUrl = (connection: BrokerConnection, brokerOrderId: string): URL =>
  new URL(replaceOrderPath(brokerOrderId), connection.baseUrl)

export const deriveStopReplaceClientOrderId = (material: {
  readonly brokerOrderId: string
  readonly symbol: string
  readonly side: PositionSide
  readonly stopPriceMicros: bigint
  readonly stopLimitPriceMicros: bigint
  readonly ratchetKey?: string
}): Result.Result<string, StopLegReplaceError> =>
  canonicalHashV1Result({
    schemaVersion: stopLegReplaceClientOrderIdSchemaVersion,
    brokerOrderId: material.brokerOrderId,
    symbol: material.symbol,
    side: material.side,
    stopPriceMicros: material.stopPriceMicros.toString(),
    stopLimitPriceMicros: material.stopLimitPriceMicros.toString(),
    ...(material.ratchetKey === undefined ? {} : { ratchetKey: material.ratchetKey }),
  }).pipe(
    Result.map((hash) => `b1r_${base64UrlEncodeHex(hash)}`),
    Result.mapError(
      () =>
        new StopLegReplaceError({
          reason: 'CANONICAL_HASH_FAILED',
          message: 'stop-leg replace client_order_id material cannot be canonically hashed',
          field: 'client_order_id',
        }),
    ),
  )

const computeQuantizedStopLimitMicros = (
  symbol: string,
  side: PositionSide,
  quantizedStopPriceMicros: bigint,
  limitSlippageBps: number,
): bigint => {
  const slippageBps = BigInt(limitSlippageBps)
  if (side === PositionSide.Long) {
    const rawLimit = (quantizedStopPriceMicros * (BPS - slippageBps) + (BPS - 1n)) / BPS
    return quantizeInstrumentPriceMicros(symbol, rawLimit, 'UP')
  }
  const rawLimit = (quantizedStopPriceMicros * (BPS + slippageBps)) / BPS
  return quantizeInstrumentPriceMicros(symbol, rawLimit, 'DOWN')
}

export const buildAtomicStopReplaceRequest = (
  input: StopLegReplaceRequestInput,
): Result.Result<AtomicStopReplaceRequest, StopLegReplaceError> =>
  Result.gen(function* () {
    const decoded = yield* decodeBaseRequest(input).pipe(
      Result.mapError(
        (cause) =>
          new StopLegReplaceError({
            reason: 'INVALID_REQUEST',
            message: `invalid stop-leg replace request: ${cause.message}`,
          }),
      ),
    )

    const long = decoded.side === PositionSide.Long
    if (!long && instrumentMarket(decoded.symbol) === MarketKind.Crypto) {
      return yield* Result.fail(
        new StopLegReplaceError({
          reason: 'UNSUPPORTED_MARKET_SIDE',
          message: `short protective stop replacement is not supported for crypto symbol ${decoded.symbol}`,
          field: 'side',
        }),
      )
    }

    if (
      long
        ? decoded.stopPriceMicros < decoded.currentStopPriceMicros
        : decoded.stopPriceMicros > decoded.currentStopPriceMicros
    ) {
      return yield* Result.fail(
        new StopLegReplaceError({
          reason: 'STOP_LOOSENS_PROTECTION',
          message: long
            ? `long stop replacement ${decoded.stopPriceMicros.toString()} loosens protection below current stop ${decoded.currentStopPriceMicros.toString()}`
            : `short stop replacement ${decoded.stopPriceMicros.toString()} loosens protection above current stop ${decoded.currentStopPriceMicros.toString()}`,
          field: 'stopPriceMicros',
        }),
      )
    }

    if (decoded.takeProfitLimitPriceMicros !== undefined) {
      const tp = decoded.takeProfitLimitPriceMicros
      if (long ? decoded.currentStopPriceMicros >= tp : decoded.currentStopPriceMicros <= tp) {
        return yield* Result.fail(
          new StopLegReplaceError({
            reason: 'STOP_CROSSES_TAKE_PROFIT',
            message: 'currentStopPriceMicros already crosses or touches takeProfitLimitPriceMicros',
            field: 'currentStopPriceMicros',
          }),
        )
      }
      if (long ? decoded.stopPriceMicros >= tp : decoded.stopPriceMicros <= tp) {
        return yield* Result.fail(
          new StopLegReplaceError({
            reason: 'STOP_CROSSES_TAKE_PROFIT',
            message: 'requested stopPriceMicros crosses or touches the sealed takeProfitLimitPriceMicros',
            field: 'stopPriceMicros',
          }),
        )
      }
    }

    const quantizedStopPriceMicros = quantizeInstrumentPriceMicros(
      decoded.symbol,
      decoded.stopPriceMicros,
      long ? 'UP' : 'DOWN',
    )

    if (quantizedStopPriceMicros <= 0n || quantizedStopPriceMicros > U128_MAX) {
      return yield* Result.fail(
        new StopLegReplaceError({
          reason: 'INVALID_QUANTIZED_PRICE',
          message: 'quantized stop price is outside positive u128 micros bounds',
          field: 'stopPriceMicros',
        }),
      )
    }

    if (
      long
        ? quantizedStopPriceMicros < decoded.currentStopPriceMicros
        : quantizedStopPriceMicros > decoded.currentStopPriceMicros
    ) {
      return yield* Result.fail(
        new StopLegReplaceError({
          reason: 'STOP_LOOSENS_PROTECTION',
          message: 'quantized stop price loosens protection relative to currentStopPriceMicros',
          field: 'stopPriceMicros',
        }),
      )
    }

    if (
      decoded.takeProfitLimitPriceMicros !== undefined &&
      (long
        ? quantizedStopPriceMicros >= decoded.takeProfitLimitPriceMicros
        : quantizedStopPriceMicros <= decoded.takeProfitLimitPriceMicros)
    ) {
      return yield* Result.fail(
        new StopLegReplaceError({
          reason: 'STOP_CROSSES_TAKE_PROFIT',
          message: 'quantized stop price crosses or touches the sealed takeProfitLimitPriceMicros',
          field: 'stopPriceMicros',
        }),
      )
    }

    const stopLimitPriceMicros = computeQuantizedStopLimitMicros(
      decoded.symbol,
      decoded.side,
      quantizedStopPriceMicros,
      decoded.limitSlippageBps,
    )

    if (
      stopLimitPriceMicros <= 0n ||
      stopLimitPriceMicros > U128_MAX ||
      (long ? stopLimitPriceMicros > quantizedStopPriceMicros : stopLimitPriceMicros < quantizedStopPriceMicros)
    ) {
      return yield* Result.fail(
        new StopLegReplaceError({
          reason: 'INVALID_QUANTIZED_PRICE',
          message: long
            ? 'quantized long stop-limit floor must be positive and at or below stopPriceMicros'
            : 'quantized short stop-limit cap must be positive and at or above stopPriceMicros',
          field: 'limitSlippageBps',
        }),
      )
    }

    const clientOrderId = yield* deriveStopReplaceClientOrderId({
      brokerOrderId: decoded.brokerOrderId,
      symbol: decoded.symbol,
      side: decoded.side,
      stopPriceMicros: quantizedStopPriceMicros,
      stopLimitPriceMicros,
      ...(decoded.ratchetKey === undefined ? {} : { ratchetKey: decoded.ratchetKey }),
    })

    const forbiddenClientOrderIds = new Set<string>([
      decoded.currentClientOrderId,
      ...(decoded.existingClientOrderIds ?? []),
    ])
    if (forbiddenClientOrderIds.has(clientOrderId)) {
      return yield* Result.fail(
        new StopLegReplaceError({
          reason: 'CLIENT_ORDER_ID_COLLISION',
          message: `derived replacement client_order_id ${clientOrderId} collides with an existing client_order_id`,
          field: 'currentClientOrderId',
        }),
      )
    }

    const path = replaceOrderPath(decoded.brokerOrderId)
    const body: AlpacaStopLegReplaceBody = {
      stop_price: microsToAlpacaDecimal(quantizedStopPriceMicros),
      limit_price: microsToAlpacaDecimal(stopLimitPriceMicros),
      client_order_id: clientOrderId,
    }

    const requestHash = yield* canonicalHashV1Result({
      method: 'PATCH',
      path,
      body,
    }).pipe(
      Result.mapError(
        () =>
          new StopLegReplaceError({
            reason: 'CANONICAL_HASH_FAILED',
            message: 'atomic stop-leg replace request cannot be canonically hashed',
          }),
      ),
    )

    return {
      method: 'PATCH',
      path,
      brokerOrderId: decoded.brokerOrderId,
      symbol: decoded.symbol,
      positionSide: decoded.side,
      orderSide: exitOrderSideForPosition(decoded.side),
      currentStopPriceMicros: decoded.currentStopPriceMicros,
      stopPriceMicros: quantizedStopPriceMicros,
      stopLimitPriceMicros,
      ...(decoded.takeProfitLimitPriceMicros === undefined
        ? {}
        : { takeProfitLimitPriceMicros: decoded.takeProfitLimitPriceMicros }),
      clientOrderId,
      body,
      requestHash,
    }
  })

const activeWorkingOrderStatuses = new Set<OrderStatus>([
  OrderStatus.New,
  OrderStatus.Accepted,
  OrderStatus.PendingNew,
  OrderStatus.AcceptedForBidding,
  OrderStatus.Held,
  OrderStatus.PartiallyFilled,
])

export const isActiveWorkingOrderStatus = (status: OrderStatus): boolean => activeWorkingOrderStatuses.has(status)

const lineageFail = (
  reason: StopReplaceLineageErrorReason,
  message: string,
  field?: string,
): Result.Result<never, StopReplaceLineageError> =>
  Result.fail(new StopReplaceLineageError({ reason, message, ...(field === undefined ? {} : { field }) }))

const parsePositiveOrderMicros = (value: string | undefined): bigint | undefined => {
  if (value === undefined || !/^[1-9][0-9]*$/.test(value)) return undefined
  const parsed = BigInt(value)
  return parsed > 0n && parsed <= U128_MAX ? parsed : undefined
}

const parseNonNegativeOrderMicros = (value: string): bigint | undefined => {
  if (!/^(?:0|[1-9][0-9]*)$/.test(value)) return undefined
  const parsed = BigInt(value)
  return parsed >= 0n && parsed <= U128_MAX ? parsed : undefined
}

export const verifyReplacedStopLineage = (
  input: VerifyReplacedStopLineageInput,
): Result.Result<VerifiedReplacedStopLineage, StopReplaceLineageError> =>
  Result.gen(function* () {
    const { request, priorStop, replacementStop, expectedQuantityAtoms, takeProfitLeg, priorTakeProfitLeg } = input
    const long = request.positionSide === PositionSide.Long

    if (priorStop.brokerOrderId !== request.brokerOrderId) {
      return yield* lineageFail(
        'PRIOR_ORDER_MISMATCH',
        `prior stop brokerOrderId ${priorStop.brokerOrderId} does not match requested ${request.brokerOrderId}`,
        'priorStop.brokerOrderId',
      )
    }

    if (priorStop.status !== OrderStatus.Replaced) {
      return yield* lineageFail(
        'PRIOR_ORDER_NOT_REPLACED',
        `prior stop status must be replaced, observed ${priorStop.status}`,
        'priorStop.status',
      )
    }

    if (replacementStop.brokerOrderId === priorStop.brokerOrderId) {
      return yield* lineageFail(
        'IDENTICAL_BROKER_ORDER_ID',
        'replacement stop must have a distinct brokerOrderId from the prior stop',
        'replacementStop.brokerOrderId',
      )
    }

    if (priorStop.replacedBy !== replacementStop.brokerOrderId) {
      return yield* lineageFail(
        'BROKEN_REPLACED_BY_LINEAGE',
        `prior stop replacedBy (${priorStop.replacedBy ?? 'undefined'}) does not point to replacement ${replacementStop.brokerOrderId}`,
        'priorStop.replacedBy',
      )
    }

    if (replacementStop.replaces !== priorStop.brokerOrderId) {
      return yield* lineageFail(
        'BROKEN_REPLACES_LINEAGE',
        `replacement stop replaces (${replacementStop.replaces ?? 'undefined'}) does not point to prior stop ${priorStop.brokerOrderId}`,
        'replacementStop.replaces',
      )
    }

    if (!isActiveWorkingOrderStatus(replacementStop.status)) {
      return yield* lineageFail(
        'REPLACEMENT_NOT_ACTIVE',
        `replacement stop must be in an active working status, observed ${replacementStop.status}`,
        'replacementStop.status',
      )
    }

    if (
      replacementStop.accountId !== priorStop.accountId ||
      replacementStop.assetId !== priorStop.assetId ||
      replacementStop.assetClass !== priorStop.assetClass
    ) {
      return yield* lineageFail(
        'ACCOUNT_OR_ASSET_MISMATCH',
        'replacement stop accountId, assetId, or assetClass differs from prior stop',
      )
    }

    if (priorStop.symbol !== request.symbol || replacementStop.symbol !== request.symbol) {
      return yield* lineageFail(
        'SYMBOL_MISMATCH',
        `stop replacement symbol mismatch: expected ${request.symbol}, prior=${priorStop.symbol}, replacement=${replacementStop.symbol}`,
        'symbol',
      )
    }

    if (priorStop.side !== request.orderSide || replacementStop.side !== request.orderSide) {
      return yield* lineageFail(
        'SIDE_MISMATCH',
        `stop replacement side mismatch: expected ${request.orderSide}, prior=${priorStop.side}, replacement=${replacementStop.side}`,
        'side',
      )
    }

    if (priorStop.orderType !== OrderType.StopLimit || replacementStop.orderType !== OrderType.StopLimit) {
      return yield* lineageFail(
        'ORDER_TYPE_MISMATCH',
        `atomic stop replacement requires stop_limit orders, observed prior=${priorStop.orderType}, replacement=${replacementStop.orderType}`,
        'orderType',
      )
    }

    if (
      replacementStop.timeInForce !== priorStop.timeInForce ||
      replacementStop.extendedHours !== priorStop.extendedHours
    ) {
      return yield* lineageFail(
        'EXECUTION_TERMS_MUTATED',
        'atomic stop replacement unexpectedly mutated timeInForce or extendedHours',
        'timeInForce',
      )
    }

    const priorQty = parsePositiveOrderMicros(priorStop.quantityAtoms)
    const replacementQuantityAtoms = replacementStop.quantityAtoms
    const replacementQty = parsePositiveOrderMicros(replacementQuantityAtoms)
    const replacementFilled = parseNonNegativeOrderMicros(replacementStop.filledQuantityAtoms)
    if (
      priorQty === undefined ||
      replacementQuantityAtoms === undefined ||
      replacementQty === undefined ||
      replacementFilled === undefined ||
      priorStop.notionalMicros !== undefined ||
      replacementStop.notionalMicros !== undefined ||
      priorStop.quantityAtoms !== replacementQuantityAtoms ||
      (expectedQuantityAtoms !== undefined && replacementQuantityAtoms !== expectedQuantityAtoms) ||
      replacementQty <= replacementFilled
    ) {
      return yield* lineageFail(
        'QUANTITY_MISMATCH',
        'replacement stop quantity differs from prior/expected stop quantity or has no remaining quantity',
        'quantityAtoms',
      )
    }

    if (
      replacementStop.clientOrderId !== request.clientOrderId ||
      replacementStop.clientOrderId === priorStop.clientOrderId
    ) {
      return yield* lineageFail(
        'CLIENT_ORDER_ID_MISMATCH',
        `replacement clientOrderId ${replacementStop.clientOrderId} does not match expected ${request.clientOrderId} or collides with prior stop`,
        'clientOrderId',
      )
    }

    const priorStopMicros = parsePositiveOrderMicros(priorStop.stopPriceMicros)
    const replacementStopMicros = parsePositiveOrderMicros(replacementStop.stopPriceMicros)
    const replacementLimitMicros = parsePositiveOrderMicros(replacementStop.limitPriceMicros)

    if (
      priorStopMicros === undefined ||
      replacementStopMicros === undefined ||
      replacementLimitMicros === undefined ||
      replacementStopMicros !== request.stopPriceMicros ||
      replacementLimitMicros !== request.stopLimitPriceMicros
    ) {
      return yield* lineageFail(
        'PRICE_MISMATCH',
        'replacement stop_price or limit_price does not match the exact requested quantized micros',
        'stopPriceMicros',
      )
    }

    if (long ? replacementStopMicros < priorStopMicros : replacementStopMicros > priorStopMicros) {
      return yield* lineageFail(
        'STOP_LOOSENS_PROTECTION',
        'verified replacement stop loosened protection relative to prior resting stop',
        'stopPriceMicros',
      )
    }

    if (priorStop.parentBrokerOrderId !== replacementStop.parentBrokerOrderId) {
      return yield* lineageFail(
        'BROKEN_OCO_LINKAGE',
        `replacement parentBrokerOrderId (${replacementStop.parentBrokerOrderId ?? 'undefined'}) broke linkage from prior parent (${priorStop.parentBrokerOrderId ?? 'undefined'})`,
        'parentBrokerOrderId',
      )
    }

    if (
      (request.takeProfitLimitPriceMicros !== undefined || priorTakeProfitLeg !== undefined) &&
      takeProfitLeg === undefined
    ) {
      return yield* lineageFail(
        'MISSING_TAKE_PROFIT_LEG',
        'OCO take-profit leg observation is required to prove atomic OCO preservation',
        'takeProfitLeg',
      )
    }

    let verifiedTakeProfitLimitMicros: bigint | undefined
    if (takeProfitLeg !== undefined) {
      const ocoParentMatch =
        replacementStop.parentBrokerOrderId !== undefined &&
        replacementStop.parentBrokerOrderId === takeProfitLeg.brokerOrderId
      const bracketSiblingMatch =
        replacementStop.parentBrokerOrderId !== undefined &&
        takeProfitLeg.parentBrokerOrderId !== undefined &&
        replacementStop.parentBrokerOrderId === takeProfitLeg.parentBrokerOrderId

      if (!ocoParentMatch && !bracketSiblingMatch) {
        return yield* lineageFail(
          'BROKEN_OCO_LINKAGE',
          'replacement stop is not linked to the observed OCO/bracket take-profit leg',
          'takeProfitLeg.parentBrokerOrderId',
        )
      }

      if (
        !isActiveWorkingOrderStatus(takeProfitLeg.status) ||
        takeProfitLeg.replacedBy !== undefined ||
        takeProfitLeg.replacedAt !== undefined ||
        takeProfitLeg.canceledAt !== undefined ||
        takeProfitLeg.expiredAt !== undefined ||
        takeProfitLeg.failedAt !== undefined
      ) {
        return yield* lineageFail(
          'TAKE_PROFIT_LEG_MUTATED',
          `OCO take-profit leg ${takeProfitLeg.brokerOrderId} is no longer untouched and active (status=${takeProfitLeg.status})`,
          'takeProfitLeg.status',
        )
      }

      const tpLimitMicros = parsePositiveOrderMicros(takeProfitLeg.limitPriceMicros)
      const tpQty = parsePositiveOrderMicros(takeProfitLeg.quantityAtoms)
      const tpFilled = parseNonNegativeOrderMicros(takeProfitLeg.filledQuantityAtoms)
      if (
        tpLimitMicros === undefined ||
        tpQty === undefined ||
        tpFilled === undefined ||
        takeProfitLeg.notionalMicros !== undefined ||
        takeProfitLeg.brokerOrderId === priorStop.brokerOrderId ||
        takeProfitLeg.brokerOrderId === replacementStop.brokerOrderId ||
        takeProfitLeg.clientOrderId === priorStop.clientOrderId ||
        takeProfitLeg.clientOrderId === replacementStop.clientOrderId ||
        takeProfitLeg.accountId !== priorStop.accountId ||
        takeProfitLeg.assetId !== priorStop.assetId ||
        takeProfitLeg.assetClass !== priorStop.assetClass ||
        takeProfitLeg.symbol !== request.symbol ||
        takeProfitLeg.side !== request.orderSide ||
        takeProfitLeg.orderType !== OrderType.Limit ||
        takeProfitLeg.stopPriceMicros !== undefined ||
        tpQty - tpFilled < replacementQty - replacementFilled ||
        (request.takeProfitLimitPriceMicros !== undefined && tpLimitMicros !== request.takeProfitLimitPriceMicros)
      ) {
        return yield* lineageFail(
          'TAKE_PROFIT_LEG_MUTATED',
          'OCO take-profit leg identity, terms, quantity coverage, or price differs from the sealed target',
          'takeProfitLeg',
        )
      }

      if (long ? replacementStopMicros >= tpLimitMicros : replacementStopMicros <= tpLimitMicros) {
        return yield* lineageFail(
          'STOP_CROSSES_TAKE_PROFIT',
          'replacement stop price crosses or touches the OCO take-profit leg limit price',
          'takeProfitLeg.limitPriceMicros',
        )
      }

      if (priorTakeProfitLeg !== undefined) {
        if (
          takeProfitLeg.brokerOrderId !== priorTakeProfitLeg.brokerOrderId ||
          takeProfitLeg.clientOrderId !== priorTakeProfitLeg.clientOrderId ||
          takeProfitLeg.limitPriceMicros !== priorTakeProfitLeg.limitPriceMicros ||
          takeProfitLeg.quantityAtoms !== priorTakeProfitLeg.quantityAtoms ||
          takeProfitLeg.filledQuantityAtoms !== priorTakeProfitLeg.filledQuantityAtoms ||
          takeProfitLeg.timeInForce !== priorTakeProfitLeg.timeInForce ||
          takeProfitLeg.extendedHours !== priorTakeProfitLeg.extendedHours ||
          takeProfitLeg.parentBrokerOrderId !== priorTakeProfitLeg.parentBrokerOrderId ||
          takeProfitLeg.side !== priorTakeProfitLeg.side ||
          takeProfitLeg.symbol !== priorTakeProfitLeg.symbol
        ) {
          return yield* lineageFail(
            'TAKE_PROFIT_LEG_MUTATED',
            'OCO take-profit leg drifted between prior and post-replace observations',
            'takeProfitLeg',
          )
        }
      }

      verifiedTakeProfitLimitMicros = tpLimitMicros
    }

    return {
      priorBrokerOrderId: priorStop.brokerOrderId,
      replacementBrokerOrderId: replacementStop.brokerOrderId,
      replacementClientOrderId: replacementStop.clientOrderId,
      symbol: request.symbol,
      positionSide: request.positionSide,
      orderSide: request.orderSide,
      quantityAtoms: replacementQuantityAtoms,
      priorStopPriceMicros: priorStopMicros,
      stopPriceMicros: replacementStopMicros,
      stopLimitPriceMicros: replacementLimitMicros,
      ...(replacementStop.parentBrokerOrderId === undefined
        ? {}
        : { parentBrokerOrderId: replacementStop.parentBrokerOrderId }),
      ...(takeProfitLeg === undefined ? {} : { takeProfitBrokerOrderId: takeProfitLeg.brokerOrderId }),
      ...(verifiedTakeProfitLimitMicros === undefined
        ? {}
        : { takeProfitLimitPriceMicros: verifiedTakeProfitLimitMicros }),
    }
  })

const parseAlpacaFailureBody = (
  bodyText: string,
): { readonly brokerCode?: string; readonly brokerMessage?: string } => {
  const trimmed = bodyText.trim()
  if (trimmed.length === 0) return {}
  const jsonResult = decodeJsonUnknown(trimmed)
  if (Result.isSuccess(jsonResult)) {
    const strictError = decodeErrorResponse(jsonResult.success)
    if (Result.isSuccess(strictError)) {
      return {
        brokerCode: String(strictError.success.code),
        brokerMessage: strictError.success.message,
      }
    }
    const looseError = decodeLooseErrorMessage(jsonResult.success)
    if (Result.isSuccess(looseError)) {
      return {
        ...(looseError.success.code === undefined ? {} : { brokerCode: String(looseError.success.code) }),
        brokerMessage: looseError.success.message,
      }
    }
  }
  return { brokerMessage: trimmed.slice(0, 500) }
}

const stopCrossedMarketPattern =
  /(?:stop[_ ]?price\s+(?:must\s+be|cannot\s+be|can(?:'t|\s+not)\s+be)\s+(?:less|greater|below|above|lower|higher|<=|>=|<|>).*(?:current|market|base|last|bid|ask|trade)\s*_?\s*price|stop[_ ]?price.*(?:cross(?:es|ed)?|through|past).*(?:current|market|base|price)|would\s+trigger\s+immediately|already\s+(?:crossed|triggered))/i

const orderAlreadyFilledPattern =
  /(?:order\s+(?:is\s+)?already\s+filled|already\s+filled|cannot\s+replace\s+(?:a\s+)?filled\s+order|unable\s+to\s+replace\s+order.*filled)/i

const orderUnreplaceablePattern =
  /(?:order\s+(?:is\s+)?already\s+(?:cancel(?:ed|led)|replaced|expired|rejected|closed|done|terminal)|already\s+(?:cancel(?:ed|led)|replaced|expired)|(?:order\s+)?(?:is\s+)?(?:not\s+replaceable|unreplaceable|cannot\s+be\s+replaced|unable\s+to\s+replace\s+order)|pending[_ ]?(?:cancel|replace))/i

export const classifyStopReplaceHttpFailure = (
  status: number,
  bodyText: string,
): StopReplaceHttpFailureClassification => {
  const parsed = parseAlpacaFailureBody(bodyText)
  const searchText = parsed.brokerMessage ?? bodyText
  const evidence = {
    ...(parsed.brokerCode === undefined ? {} : { brokerCode: parsed.brokerCode }),
    ...(parsed.brokerMessage === undefined ? {} : { brokerMessage: parsed.brokerMessage }),
  }

  if (status === 429) {
    return {
      action: StopReplaceHttpRecoveryAction.RetryableTransport,
      detail: 'RATE_LIMITED',
      status,
      retryable: true,
      message: 'Alpaca rate-limited atomic stop-leg replacement; retry with backoff while existing stop stays active',
      ...evidence,
    }
  }

  if (status >= 500 && status <= 599) {
    return {
      action: StopReplaceHttpRecoveryAction.RetryableTransport,
      detail: 'BROKER_SERVER_ERROR',
      status,
      retryable: true,
      message: `Alpaca returned HTTP ${status} during atomic stop-leg replacement; re-read state and retry safely`,
      ...evidence,
    }
  }

  if (status === 422) {
    if (stopCrossedMarketPattern.test(searchText)) {
      return {
        action: StopReplaceHttpRecoveryAction.RetraceOrUnreplaceable,
        detail: 'STOP_CROSSED_MARKET',
        status,
        retryable: false,
        message:
          'Alpaca rejected stop replacement because new stop crossed current market; keep existing protection, re-read broker state, or trigger immediate APP_LIMIT exit',
        ...evidence,
      }
    }
    if (orderAlreadyFilledPattern.test(searchText)) {
      return {
        action: StopReplaceHttpRecoveryAction.RetraceOrUnreplaceable,
        detail: 'ORDER_ALREADY_FILLED',
        status,
        retryable: false,
        message: 'Alpaca rejected stop replacement because the stop leg is already filled; re-read broker state',
        ...evidence,
      }
    }
    if (orderUnreplaceablePattern.test(searchText)) {
      return {
        action: StopReplaceHttpRecoveryAction.RetraceOrUnreplaceable,
        detail: 'ORDER_UNREPLACEABLE',
        status,
        retryable: false,
        message:
          'Alpaca rejected stop replacement because the order is canceled, replaced, expired, or pending replace/cancel; re-read broker state',
        ...evidence,
      }
    }
    return {
      action: StopReplaceHttpRecoveryAction.FatalContract,
      detail: 'CONTRACT_VALIDATION_REJECTED',
      status,
      retryable: false,
      message: 'Alpaca rejected atomic stop-leg replacement with a non-retrace HTTP 422 contract validation failure',
      ...evidence,
    }
  }

  if (status === 400) {
    return {
      action: StopReplaceHttpRecoveryAction.FatalContract,
      detail: 'BAD_REQUEST',
      status,
      retryable: false,
      message: 'Alpaca rejected atomic stop-leg replacement as a malformed HTTP 400 request',
      ...evidence,
    }
  }

  if (status === 401) {
    return {
      action: StopReplaceHttpRecoveryAction.FatalContract,
      detail: 'AUTHENTICATION_FAILED',
      status,
      retryable: false,
      message: 'Alpaca rejected atomic stop-leg replacement due to HTTP 401 authentication failure',
      ...evidence,
    }
  }

  if (status === 403) {
    return {
      action: StopReplaceHttpRecoveryAction.FatalContract,
      detail: 'FORBIDDEN',
      status,
      retryable: false,
      message: 'Alpaca rejected atomic stop-leg replacement with HTTP 403 forbidden',
      ...evidence,
    }
  }

  if (status === 404) {
    return {
      action: StopReplaceHttpRecoveryAction.FatalContract,
      detail: 'ORDER_NOT_FOUND',
      status,
      retryable: false,
      message: 'Alpaca returned HTTP 404 order not found for atomic stop-leg replacement',
      ...evidence,
    }
  }

  return {
    action: StopReplaceHttpRecoveryAction.FatalContract,
    detail: 'UNEXPECTED_HTTP_STATUS',
    status,
    retryable: false,
    message: `Alpaca returned unexpected HTTP ${status} for atomic stop-leg replacement`,
    ...evidence,
  }
}
