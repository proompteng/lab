import { Result, Schema } from 'effect'

import { sha256 } from '../hash'
import { compareIntradayInstants } from '../market-data/intraday/time'
import { quantityFromDecimal } from '../quantity'
import { Sha256Schema, UtcInstantSchema, isUtcSourceTimestamp, strictParseOptions } from '../schemas'
import type { IntentBinding } from '../db/intent-bindings'
import {
  isBracketProtection,
  isEquityShortProtection,
  isStopProtection,
  type Order,
  type OrderSide,
  type OrderType,
  type TimeInForce,
} from '../execution/contracts'
import { fillObservation, orderObservation, type BrokerEventInput, type FillEventInput } from './observations'
import { fillActivityIdentity } from './activities'
import { OrderResponseSchema, U128_MAX, responseParseOptions } from './alpaca/model'
import { normalizeOrderResult } from './alpaca/normalizers'
import {
  alpacaOrderSideToContract,
  alpacaOrderTypeToContract,
  alpacaTimeInForceToContract,
} from './alpaca/wire-adapters'
import { BrokerNotificationSchema, type BrokerNotification } from './notifications'

type OrderEventInput = Extract<BrokerEventInput, { readonly _tag: 'Order' }>

const TradeUpdateFrameSchema = Schema.fromJsonString(
  Schema.Struct({
    stream: Schema.Literal('trade_updates'),
    data: Schema.StructWithRest(
      Schema.Struct({
        event: Schema.NonEmptyString,
        timestamp: Schema.NonEmptyString,
        order: Schema.Struct({
          ...OrderResponseSchema.fields,
          group_id: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isUUID()))),
          group_role: Schema.optionalKey(Schema.NullOr(Schema.Literals(['entry', 'take_profit', 'stop_loss']))),
          cancel_requested_at: Schema.optionalKey(Schema.Unknown),
          position_intent: Schema.optionalKey(Schema.Unknown),
        }),
        execution_id: Schema.optionalKey(Schema.String.check(Schema.isUUID())),
        price: Schema.optionalKey(Schema.NonEmptyString),
        qty: Schema.optionalKey(Schema.NonEmptyString),
      }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  }),
)

const projectedEvents = new Set([
  'held',
  'accepted',
  'new',
  'fill',
  'partial_fill',
  'canceled',
  'expired',
  'done_for_day',
  'replaced',
  'rejected',
  'pending_new',
  'stopped',
  'pending_cancel',
  'pending_replace',
  'calculated',
  'suspended',
  'order_replace_rejected',
  'order_cancel_rejected',
])

export enum BrokerStreamReconciliationReason {
  LegacyReceipt = 'LEGACY_RECEIPT',
  SessionBoundary = 'SESSION_BOUNDARY',
  UnresolvedGap = 'UNRESOLVED_GAP',
  InvalidFrame = 'INVALID_FRAME',
  UnsupportedEvent = 'UNSUPPORTED_EVENT',
  MissingIntent = 'MISSING_INTENT',
  ProtectionBindingPending = 'PROTECTION_BINDING_PENDING',
  InvalidOrder = 'INVALID_ORDER',
  InvalidFill = 'INVALID_FILL',
  ProjectionConflict = 'PROJECTION_CONFLICT',
}

export const BrokerSourceProjectionReceiptSchema = Schema.TaggedUnion({
  CanonicallyCovered: {
    eventId: Sha256Schema,
    observedAt: UtcInstantSchema,
  },
  Projected: {
    eventId: Sha256Schema,
    observedAt: UtcInstantSchema,
    orderEventId: Sha256Schema,
    fillEventId: Schema.optionalKey(Sha256Schema),
  },
  ReconcileRequired: {
    eventId: Sha256Schema,
    observedAt: UtcInstantSchema,
    reason: Schema.Enum(BrokerStreamReconciliationReason),
  },
})
export type BrokerSourceProjectionReceipt = typeof BrokerSourceProjectionReceiptSchema.Type

export type BrokerSourceProjectionAttempt =
  | BrokerSourceProjectionReceipt
  | {
      readonly _tag: 'AwaitingProtection'
      readonly eventId: string
      readonly observedAt: string
      readonly deadlineAt: string
    }

export type BrokerTradeUpdateProjection =
  | {
      readonly _tag: 'ProtectionBindingRequired'
      readonly eventId: string
      readonly observedAt: string
      readonly brokerOrderId: string
      readonly clientOrderId: string
      readonly canWait: boolean
    }
  | {
      readonly _tag: 'ReconcileRequired'
      readonly eventId: string
      readonly observedAt: string
      readonly reason: BrokerStreamReconciliationReason
    }
  | {
      readonly _tag: 'Project'
      readonly eventId: string
      readonly observedAt: string
      readonly brokerEvent: string
      readonly order: OrderEventInput
      readonly fill?: FillEventInput
    }

const reconcile = (
  notification: BrokerNotification,
  reason: BrokerStreamReconciliationReason,
): BrokerTradeUpdateProjection => ({
  _tag: 'ReconcileRequired',
  eventId: notification.eventId,
  observedAt: notification.receivedAt,
  reason,
})

export interface DecodedFillFreeCancelTradeUpdate {
  readonly brokerEvent: 'canceled' | 'pending_cancel'
  readonly eventTimestamp: string
  readonly receivedAt: string
  readonly bracketCancel?: {
    readonly groupId: string
    readonly canceledAt: string
    readonly executionId?: string
  }
  readonly order: {
    readonly accountId: string
    readonly brokerOrderId: string
    readonly clientOrderId: string
    readonly symbol: string
    readonly side: OrderSide
    readonly orderType: OrderType
    readonly timeInForce: TimeInForce
    readonly quantityAtoms: string
    readonly filledQuantityAtoms: string
    readonly limitPriceMicros?: string
    readonly stopPriceMicros?: string
    readonly replaces?: string
    readonly replacedBy?: string
    readonly updatedAt?: string
    readonly canceledAt?: string
  }
}

// PAPER can attach an execution ID to the venue's terminal take-profit cancellation.
// This is a candidate for paired verification, never evidence of release by itself.
const cancellationFields = new Set(['event', 'order', 'execution_id', 'timestamp', 'at', 'event_id'])
const paperBracketCancel = (
  data: typeof TradeUpdateFrameSchema.Type.data,
  receivedAt: string,
): DecodedFillFreeCancelTradeUpdate['bracketCancel'] => {
  const { order, timestamp, at, event_id: eventId } = data
  const profit = order.group_role === 'take_profit'
  if (
    data.event !== 'canceled' ||
    (at !== undefined &&
      (typeof at !== 'string' || !isUtcSourceTimestamp(at) || compareIntradayInstants(at, receivedAt) > 0)) ||
    (eventId !== undefined && (typeof eventId !== 'string' || !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(eventId))) ||
    order.order_class !== 'bracket' ||
    order.group_id == null ||
    order.asset_class !== 'us_equity' ||
    (order.side !== 'sell' && order.side !== 'buy') ||
    (order.position_intent !== undefined &&
      order.position_intent !== (order.side === 'buy' ? 'buy_to_close' : 'sell_to_close')) ||
    order.extended_hours ||
    order.time_in_force !== 'day' ||
    order.type !== order.order_type ||
    order.limit_price === null ||
    order.trail_price !== null ||
    order.trail_percent !== null ||
    order.hwm !== null ||
    (profit
      ? order.type !== 'limit' || order.stop_price !== null || timestamp !== order.canceled_at
      : order.group_role !== 'stop_loss' ||
        order.type !== 'stop_limit' ||
        order.stop_price === null ||
        data.execution_id !== undefined) ||
    order.filled_qty !== '0' ||
    order.canceled_at === null ||
    order.updated_at == null ||
    !isUtcSourceTimestamp(timestamp) ||
    compareIntradayInstants(order.created_at, order.canceled_at) > 0 ||
    (order.cancel_requested_at != null &&
      (typeof order.cancel_requested_at !== 'string' ||
        !isUtcSourceTimestamp(order.cancel_requested_at) ||
        compareIntradayInstants(order.cancel_requested_at, order.canceled_at) > 0)) ||
    compareIntradayInstants(order.canceled_at, timestamp) > 0 ||
    compareIntradayInstants(timestamp, receivedAt) > 0 ||
    compareIntradayInstants(order.canceled_at, order.updated_at) > 0 ||
    compareIntradayInstants(order.updated_at, receivedAt) > 0
  )
    return undefined
  return {
    groupId: order.group_id,
    canceledAt: order.canceled_at,
    ...(data.execution_id === undefined ? {} : { executionId: data.execution_id }),
  }
}

export const decodeFillFreeCancelTradeUpdate = (notificationJson: string, expectedAccountId: string) => {
  const decodedNotification = Schema.decodeUnknownResult(
    Schema.fromJsonString(BrokerNotificationSchema),
    strictParseOptions,
  )(notificationJson)
  if (Result.isFailure(decodedNotification)) return Result.fail('cancel-notification' as const)
  const notification = decodedNotification.success
  if (notification._tag !== 'TradeUpdate' || notification.session.accountId !== expectedAccountId)
    return Result.fail('cancel-session' as const)
  const decodedFrame = Schema.decodeUnknownResult(TradeUpdateFrameSchema, responseParseOptions)(notification.frameJson)
  if (Result.isFailure(decodedFrame)) return Result.fail('cancel-frame' as const)
  const { data } = decodedFrame.success
  if (data.event !== 'canceled' && data.event !== 'pending_cancel') return Result.fail('cancel-event' as const)
  // Includes pending reports received after a proof was recorded. An ID-free update
  // can still carry contradictory fill details or an unexpected settlement payload.
  if (Object.keys(data).some((key) => !cancellationFields.has(key))) return Result.fail('cancel-fill-fields' as const)
  const bracketCancel = paperBracketCancel(data, notification.receivedAt)
  if (data.execution_id !== undefined && bracketCancel === undefined) return Result.fail('cancel-execution-id' as const)
  const normalizedOrder = normalizeOrderResult(data.order, expectedAccountId, notification.receivedAt)
  if (Result.isFailure(normalizedOrder)) return Result.fail('cancel-order' as const)
  const nativeOrder = normalizedOrder.success
  if (
    nativeOrder.filledQuantityAtoms === '0' &&
    (nativeOrder.filledAt !== undefined || nativeOrder.filledAveragePriceMicros !== undefined)
  )
    return Result.fail('cancel-fill-fields' as const)
  if (
    nativeOrder.status !== data.event ||
    data.order.failed_at !== null ||
    data.order.expired_at !== null ||
    data.order.replaced_at !== null ||
    nativeOrder.legs !== undefined ||
    nativeOrder.notionalMicros !== undefined ||
    nativeOrder.quantityAtoms === undefined ||
    nativeOrder.replaces !== undefined ||
    nativeOrder.replacedBy !== undefined
  )
    return Result.fail('cancel-terms' as const)
  const orderType = alpacaOrderTypeToContract(nativeOrder.orderType)
  const timeInForce = alpacaTimeInForceToContract(nativeOrder.timeInForce)
  if (orderType === undefined || timeInForce === undefined) return Result.fail('cancel-type' as const)
  return Result.succeed<DecodedFillFreeCancelTradeUpdate>({
    brokerEvent: data.event,
    ...(bracketCancel === undefined ? {} : { bracketCancel }),
    eventTimestamp: data.timestamp,
    receivedAt: notification.receivedAt,
    order: {
      accountId: nativeOrder.accountId,
      brokerOrderId: nativeOrder.brokerOrderId,
      clientOrderId: nativeOrder.clientOrderId,
      symbol: nativeOrder.symbol,
      side: alpacaOrderSideToContract(nativeOrder.side),
      orderType,
      timeInForce,
      quantityAtoms: nativeOrder.quantityAtoms,
      filledQuantityAtoms: nativeOrder.filledQuantityAtoms,
      ...(nativeOrder.limitPriceMicros === undefined ? {} : { limitPriceMicros: nativeOrder.limitPriceMicros }),
      ...(nativeOrder.stopPriceMicros === undefined ? {} : { stopPriceMicros: nativeOrder.stopPriceMicros }),
      ...(nativeOrder.updatedAt === undefined ? {} : { updatedAt: nativeOrder.updatedAt }),
      ...(nativeOrder.canceledAt === undefined ? {} : { canceledAt: nativeOrder.canceledAt }),
    },
  })
}

export const projectBrokerTradeUpdate = (
  notification: BrokerNotification,
  bindings: readonly IntentBinding[],
  protectionOrder?: Order,
): BrokerTradeUpdateProjection => {
  if (notification._tag === 'SessionReady')
    return reconcile(notification, BrokerStreamReconciliationReason.SessionBoundary)
  const decoded = Schema.decodeUnknownResult(TradeUpdateFrameSchema, responseParseOptions)(notification.frameJson)
  if (Result.isFailure(decoded)) return reconcile(notification, BrokerStreamReconciliationReason.InvalidFrame)
  const { data } = decoded.success
  if (!projectedEvents.has(data.event))
    return reconcile(notification, BrokerStreamReconciliationReason.UnsupportedEvent)
  const normalizedOrder = normalizeOrderResult(data.order, notification.session.accountId, notification.receivedAt)
  if (Result.isFailure(normalizedOrder)) return reconcile(notification, BrokerStreamReconciliationReason.InvalidOrder)
  const nativeOrder = normalizedOrder.success
  if (
    (data.event === 'held' || data.event === 'accepted') &&
    (nativeOrder.status !== data.event ||
      nativeOrder.filledQuantityAtoms !== '0' ||
      nativeOrder.filledAt !== undefined ||
      nativeOrder.filledAveragePriceMicros !== undefined ||
      data.execution_id !== undefined ||
      data.price !== undefined ||
      data.qty !== undefined)
  )
    return reconcile(notification, BrokerStreamReconciliationReason.InvalidOrder)
  const evidence = {
    status: 200,
    requestId: notification.eventId,
    contentHash: sha256(notification.frameJson),
    observedAt: notification.receivedAt,
  }
  const unboundOrder = orderObservation(nativeOrder, evidence)
  if (Result.isFailure(unboundOrder) || unboundOrder.success._tag !== 'Order')
    return reconcile(notification, BrokerStreamReconciliationReason.InvalidOrder)
  const matchingBindings = bindings.filter((binding) => binding.clientOrderId === data.order.client_order_id)
  let binding = matchingBindings.length === 1 ? matchingBindings[0] : undefined
  let parentBrokerOrderId: string | undefined
  if (binding === undefined) {
    if (matchingBindings.length !== 0) return reconcile(notification, BrokerStreamReconciliationReason.MissingIntent)
    const role = data.order.group_role
    if (
      data.order.group_id == null ||
      (role !== 'take_profit' && role !== 'stop_loss') ||
      (nativeOrder.orderClass !== 'bracket' && nativeOrder.orderClass !== 'oco') ||
      nativeOrder.legs !== undefined ||
      nativeOrder.notionalMicros !== undefined ||
      nativeOrder.extendedHours ||
      nativeOrder.timeInForce !== 'day' ||
      nativeOrder.orderType !== (role === 'stop_loss' ? 'stop_limit' : 'limit')
    )
      return reconcile(notification, BrokerStreamReconciliationReason.MissingIntent)
    const candidate = unboundOrder.success.order
    const quantity = nativeOrder.quantityAtoms
    const matchesProtectedTerms = (candidateBinding: IntentBinding): boolean => {
      const terms = candidateBinding.protection
      const expectedQuantity = candidateBinding.quantityAtoms
      return (
        terms !== undefined &&
        !isStopProtection(terms) &&
        candidateBinding.symbol === candidate.symbol &&
        candidate.side === (isEquityShortProtection(terms) ? 'BUY' : 'SELL') &&
        quantity !== undefined &&
        expectedQuantity !== undefined &&
        BigInt(quantity) > 0n &&
        BigInt(quantity) <= BigInt(expectedQuantity) &&
        nativeOrder.orderClass === (isBracketProtection(terms) ? 'bracket' : 'oco') &&
        nativeOrder.limitPriceMicros ===
          (role === 'stop_loss' ? terms.stopLimitPriceMicros : terms.profitLimitPriceMicros) &&
        nativeOrder.stopPriceMicros === (role === 'stop_loss' ? terms.stopPriceMicros : undefined)
      )
    }
    if (protectionOrder === undefined) {
      if (!bindings.some(matchesProtectedTerms))
        return reconcile(notification, BrokerStreamReconciliationReason.MissingIntent)
      return {
        _tag: 'ProtectionBindingRequired',
        eventId: notification.eventId,
        observedAt: notification.receivedAt,
        brokerOrderId: nativeOrder.brokerOrderId,
        clientOrderId: nativeOrder.clientOrderId,
        canWait:
          (data.event === 'held' || data.event === 'accepted') &&
          nativeOrder.filledQuantityAtoms === '0' &&
          nativeOrder.filledAt === undefined &&
          nativeOrder.filledAveragePriceMicros === undefined &&
          data.execution_id === undefined &&
          data.price === undefined &&
          data.qty === undefined,
      }
    }
    const inherited = bindings.filter((candidateBinding) => candidateBinding.intentId === protectionOrder.intentId)
    binding = inherited.length === 1 ? inherited[0] : undefined
    if (
      binding === undefined ||
      !matchesProtectedTerms(binding) ||
      protectionOrder.parentBrokerOrderId === undefined ||
      protectionOrder.brokerOrderId === protectionOrder.parentBrokerOrderId ||
      protectionOrder.accountId !== candidate.accountId ||
      protectionOrder.brokerOrderId !== candidate.brokerOrderId ||
      protectionOrder.clientOrderId !== candidate.clientOrderId ||
      protectionOrder.symbol !== candidate.symbol ||
      protectionOrder.side !== candidate.side ||
      protectionOrder.orderType !== candidate.orderType ||
      protectionOrder.timeInForce !== candidate.timeInForce
    )
      return reconcile(notification, BrokerStreamReconciliationReason.InvalidOrder)
    parentBrokerOrderId = protectionOrder.parentBrokerOrderId
  }
  if (binding === undefined) return reconcile(notification, BrokerStreamReconciliationReason.MissingIntent)
  const boundOrder = parentBrokerOrderId === undefined ? nativeOrder : { ...nativeOrder, parentBrokerOrderId }
  const order = orderObservation(boundOrder, evidence, binding.intentId)
  if (Result.isFailure(order) || order.success._tag !== 'Order')
    return reconcile(notification, BrokerStreamReconciliationReason.InvalidOrder)
  if (data.event !== 'fill' && data.event !== 'partial_fill') {
    return {
      _tag: 'Project',
      eventId: notification.eventId,
      observedAt: notification.receivedAt,
      brokerEvent: data.event,
      order: order.success,
    }
  }
  const executionId = data.execution_id
  if (executionId === undefined || data.price === undefined || data.qty === undefined)
    return reconcile(notification, BrokerStreamReconciliationReason.InvalidFill)
  const price = quantityFromDecimal(data.price)
  const quantity = quantityFromDecimal(data.qty)
  if (
    Result.isFailure(price) ||
    Result.isFailure(quantity) ||
    price.success <= 0n ||
    quantity.success <= 0n ||
    price.success > U128_MAX ||
    quantity.success > U128_MAX
  )
    return reconcile(notification, BrokerStreamReconciliationReason.InvalidFill)
  const identity = Result.try({
    try: () => fillActivityIdentity(executionId, data.timestamp),
    catch: () => BrokerStreamReconciliationReason.InvalidFill,
  })
  if (Result.isFailure(identity)) return reconcile(notification, identity.failure)
  const fill = fillObservation(
    {
      accountId: notification.session.accountId,
      activityId: identity.success.activityId,
      brokerOrderId: normalizedOrder.success.brokerOrderId,
      symbol: normalizedOrder.success.symbol,
      side: normalizedOrder.success.side,
      quantityAtoms: quantity.success.toString(),
      priceAtoms: price.success.toString(),
      transactionTime: identity.success.transactionTime,
    },
    boundOrder,
    evidence,
    { intentId: binding.intentId },
  )
  return Result.isFailure(fill)
    ? reconcile(notification, BrokerStreamReconciliationReason.InvalidFill)
    : {
        _tag: 'Project',
        eventId: notification.eventId,
        observedAt: notification.receivedAt,
        brokerEvent: data.event,
        order: order.success,
        fill: fill.success,
      }
}
