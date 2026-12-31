import { Schema } from 'effect'

import {
  AccountStatus as ContractAccountStatus,
  OrderSide as ContractOrderSide,
  OrderStatus as ContractOrderStatus,
  OrderType as ContractOrderType,
  TimeInForce as ContractTimeInForce,
} from '../../execution/contracts'
import {
  AccountStatus as AlpacaAccountStatus,
  OrderSide as AlpacaOrderSide,
  OrderStatus as AlpacaOrderStatus,
  OrderType as AlpacaOrderType,
  TimeInForce as AlpacaTimeInForce,
  type Account as AlpacaAccount,
} from './model'

export type AlpacaAccountStatusWire = AlpacaAccountStatus
export type AlpacaOrderSideWire = AlpacaOrderSide
export type AlpacaOrderTypeWire = AlpacaOrderType
export type AlpacaOrderStatusWire = AlpacaOrderStatus
export type AlpacaTimeInForceWire = AlpacaTimeInForce

export const AlpacaOrderSideWireSchema = Schema.Enum(AlpacaOrderSide)
export const AlpacaOrderTypeWireSchema = Schema.Enum(AlpacaOrderType)
export const AlpacaOrderStatusWireSchema = Schema.Enum(AlpacaOrderStatus)
export const AlpacaTimeInForceWireSchema = Schema.Enum(AlpacaTimeInForce)

export const AlpacaExecutionOrderTypeWireSchema = Schema.Literals([AlpacaOrderType.Limit, AlpacaOrderType.StopLimit])

export const AlpacaFrozenOrderTypeWireSchema = Schema.Literals([AlpacaOrderType.Limit, AlpacaOrderType.Market])

export const AlpacaExecutionTimeInForceWireSchema = Schema.Literals([
  AlpacaTimeInForce.Day,
  AlpacaTimeInForce.ImmediateOrCancel,
  AlpacaTimeInForce.GoodUntilCanceled,
])

export const AlpacaFrozenTimeInForceWireSchema = Schema.Literals([
  AlpacaTimeInForce.ImmediateOrCancel,
  AlpacaTimeInForce.Day,
])

export const AlpacaReplayOrderStatusWireSchema = Schema.Literals([
  AlpacaOrderStatus.New,
  AlpacaOrderStatus.Held,
  AlpacaOrderStatus.Replaced,
  AlpacaOrderStatus.PartiallyFilled,
  AlpacaOrderStatus.Filled,
  AlpacaOrderStatus.Canceled,
  AlpacaOrderStatus.Expired,
  AlpacaOrderStatus.Rejected,
])

export type AlpacaExecutionOrderTypeWire = typeof AlpacaExecutionOrderTypeWireSchema.Type
export type AlpacaExecutionTimeInForceWire = typeof AlpacaExecutionTimeInForceWireSchema.Type
export type AlpacaReplayOrderStatusWire = typeof AlpacaReplayOrderStatusWireSchema.Type

export const alpacaAccountStatusToContract = (status: AlpacaAccountStatus): ContractAccountStatus => {
  switch (status) {
    case AlpacaAccountStatus.AccountClosed:
      return ContractAccountStatus.Closed
    case AlpacaAccountStatus.Active:
      return ContractAccountStatus.Active
    case AlpacaAccountStatus.AccountUpdated:
    case AlpacaAccountStatus.ActionRequired:
    case AlpacaAccountStatus.AmlReview:
    case AlpacaAccountStatus.ApprovalPending:
    case AlpacaAccountStatus.Approved:
    case AlpacaAccountStatus.Disabled:
    case AlpacaAccountStatus.DisablePending:
    case AlpacaAccountStatus.Edited:
    case AlpacaAccountStatus.Inactive:
    case AlpacaAccountStatus.KycSubmitted:
    case AlpacaAccountStatus.Limited:
    case AlpacaAccountStatus.Onboarding:
    case AlpacaAccountStatus.SandboxOnly:
    case AlpacaAccountStatus.ReapprovalPending:
    case AlpacaAccountStatus.Rejected:
    case AlpacaAccountStatus.Resubmitted:
    case AlpacaAccountStatus.SignedUp:
    case AlpacaAccountStatus.SubmissionFailed:
    case AlpacaAccountStatus.Submitted:
      return ContractAccountStatus.Restricted
    default: {
      const _exhaustive: never = status
      return _exhaustive
    }
  }
}

export const toContractAccountStatus = (
  account: Pick<AlpacaAccount, 'status' | 'accountBlocked' | 'tradingBlocked' | 'tradeSuspendedByUser'>,
): ContractAccountStatus => {
  const status = alpacaAccountStatusToContract(account.status)
  if (status === ContractAccountStatus.Closed) return ContractAccountStatus.Closed
  if (
    status === ContractAccountStatus.Active &&
    !account.accountBlocked &&
    !account.tradingBlocked &&
    !account.tradeSuspendedByUser
  ) {
    return ContractAccountStatus.Active
  }
  return ContractAccountStatus.Restricted
}

export function contractAccountStatusToAlpaca(status: ContractAccountStatus.Active): AlpacaAccountStatus.Active
export function contractAccountStatusToAlpaca(status: ContractAccountStatus): AlpacaAccountStatus
export function contractAccountStatusToAlpaca(status: ContractAccountStatus): AlpacaAccountStatus {
  switch (status) {
    case ContractAccountStatus.Active:
      return AlpacaAccountStatus.Active
    case ContractAccountStatus.Closed:
      return AlpacaAccountStatus.AccountClosed
    case ContractAccountStatus.Restricted:
      return AlpacaAccountStatus.Disabled
    default: {
      const _exhaustive: never = status
      return _exhaustive
    }
  }
}

export const alpacaOrderSideToContract = (side: AlpacaOrderSide): ContractOrderSide => {
  switch (side) {
    case AlpacaOrderSide.Buy:
      return ContractOrderSide.Buy
    case AlpacaOrderSide.Sell:
      return ContractOrderSide.Sell
    default: {
      const _exhaustive: never = side
      return _exhaustive
    }
  }
}

export const contractOrderSideToAlpaca = (side: ContractOrderSide): AlpacaOrderSide => {
  switch (side) {
    case ContractOrderSide.Buy:
      return AlpacaOrderSide.Buy
    case ContractOrderSide.Sell:
      return AlpacaOrderSide.Sell
    default: {
      const _exhaustive: never = side
      return _exhaustive
    }
  }
}

export const alpacaOrderTypeToContract = (orderType: AlpacaOrderType): ContractOrderType | undefined => {
  switch (orderType) {
    case AlpacaOrderType.Market:
      return ContractOrderType.Market
    case AlpacaOrderType.Limit:
      return ContractOrderType.Limit
    case AlpacaOrderType.StopLimit:
      return ContractOrderType.StopLimit
    case AlpacaOrderType.Stop:
    case AlpacaOrderType.TrailingStop:
      return undefined
    default: {
      const _exhaustive: never = orderType
      return _exhaustive
    }
  }
}

export const isUnboundedAlpacaOrderType = (orderType: AlpacaOrderType): boolean =>
  orderType === AlpacaOrderType.Stop || orderType === AlpacaOrderType.TrailingStop

export function contractOrderTypeToAlpaca(
  orderType: ContractOrderType.Limit | ContractOrderType.StopLimit,
): AlpacaOrderType.Limit | AlpacaOrderType.StopLimit
export function contractOrderTypeToAlpaca(
  orderType: ContractOrderType,
): AlpacaOrderType.Market | AlpacaOrderType.Limit | AlpacaOrderType.StopLimit
export function contractOrderTypeToAlpaca(
  orderType: ContractOrderType,
): AlpacaOrderType.Market | AlpacaOrderType.Limit | AlpacaOrderType.StopLimit {
  switch (orderType) {
    case ContractOrderType.Market:
      return AlpacaOrderType.Market
    case ContractOrderType.Limit:
      return AlpacaOrderType.Limit
    case ContractOrderType.StopLimit:
      return AlpacaOrderType.StopLimit
    default: {
      const _exhaustive: never = orderType
      return _exhaustive
    }
  }
}

export const alpacaTimeInForceToContract = (timeInForce: AlpacaTimeInForce): ContractTimeInForce | undefined => {
  switch (timeInForce) {
    case AlpacaTimeInForce.Day:
      return ContractTimeInForce.Day
    case AlpacaTimeInForce.GoodUntilCanceled:
      return ContractTimeInForce.GoodUntilCanceled
    case AlpacaTimeInForce.ImmediateOrCancel:
      return ContractTimeInForce.ImmediateOrCancel
    case AlpacaTimeInForce.FillOrKill:
      return ContractTimeInForce.FillOrKill
    case AlpacaTimeInForce.Opening:
    case AlpacaTimeInForce.Closing:
      return undefined
    default: {
      const _exhaustive: never = timeInForce
      return _exhaustive
    }
  }
}

export function contractTimeInForceToAlpaca(
  timeInForce: ContractTimeInForce.Day | ContractTimeInForce.ImmediateOrCancel | ContractTimeInForce.GoodUntilCanceled,
): AlpacaTimeInForce.Day | AlpacaTimeInForce.ImmediateOrCancel | AlpacaTimeInForce.GoodUntilCanceled
export function contractTimeInForceToAlpaca(
  timeInForce: ContractTimeInForce,
):
  | AlpacaTimeInForce.Day
  | AlpacaTimeInForce.GoodUntilCanceled
  | AlpacaTimeInForce.ImmediateOrCancel
  | AlpacaTimeInForce.FillOrKill
export function contractTimeInForceToAlpaca(
  timeInForce: ContractTimeInForce,
):
  | AlpacaTimeInForce.Day
  | AlpacaTimeInForce.GoodUntilCanceled
  | AlpacaTimeInForce.ImmediateOrCancel
  | AlpacaTimeInForce.FillOrKill {
  switch (timeInForce) {
    case ContractTimeInForce.Day:
      return AlpacaTimeInForce.Day
    case ContractTimeInForce.GoodUntilCanceled:
      return AlpacaTimeInForce.GoodUntilCanceled
    case ContractTimeInForce.ImmediateOrCancel:
      return AlpacaTimeInForce.ImmediateOrCancel
    case ContractTimeInForce.FillOrKill:
      return AlpacaTimeInForce.FillOrKill
    default: {
      const _exhaustive: never = timeInForce
      return _exhaustive
    }
  }
}

export const alpacaOrderStatusToContract = (status: AlpacaOrderStatus): ContractOrderStatus => {
  switch (status) {
    case AlpacaOrderStatus.New:
      return ContractOrderStatus.New
    case AlpacaOrderStatus.PartiallyFilled:
      return ContractOrderStatus.PartiallyFilled
    case AlpacaOrderStatus.Filled:
      return ContractOrderStatus.Filled
    case AlpacaOrderStatus.Canceled:
      return ContractOrderStatus.Canceled
    case AlpacaOrderStatus.Expired:
      return ContractOrderStatus.Expired
    case AlpacaOrderStatus.Rejected:
      return ContractOrderStatus.Rejected
    case AlpacaOrderStatus.Replaced:
      return ContractOrderStatus.Replaced
    case AlpacaOrderStatus.Accepted:
    case AlpacaOrderStatus.AcceptedForBidding:
    case AlpacaOrderStatus.PendingCancel:
    case AlpacaOrderStatus.PendingNew:
    case AlpacaOrderStatus.PendingReplace:
    case AlpacaOrderStatus.PendingReview:
    case AlpacaOrderStatus.DoneForDay:
    case AlpacaOrderStatus.Calculated:
    case AlpacaOrderStatus.Held:
    case AlpacaOrderStatus.Stopped:
    case AlpacaOrderStatus.Suspended:
      return ContractOrderStatus.Pending
    default: {
      const _exhaustive: never = status
      return _exhaustive
    }
  }
}

export const contractOrderStatusToAlpaca = (
  status: Exclude<ContractOrderStatus, ContractOrderStatus.Pending>,
): Exclude<AlpacaReplayOrderStatusWire, AlpacaOrderStatus.Held> => {
  switch (status) {
    case ContractOrderStatus.New:
      return AlpacaOrderStatus.New
    case ContractOrderStatus.PartiallyFilled:
      return AlpacaOrderStatus.PartiallyFilled
    case ContractOrderStatus.Filled:
      return AlpacaOrderStatus.Filled
    case ContractOrderStatus.Canceled:
      return AlpacaOrderStatus.Canceled
    case ContractOrderStatus.Expired:
      return AlpacaOrderStatus.Expired
    case ContractOrderStatus.Rejected:
      return AlpacaOrderStatus.Rejected
    case ContractOrderStatus.Replaced:
      return AlpacaOrderStatus.Replaced
    default: {
      const _exhaustive: never = status
      return _exhaustive
    }
  }
}

export const alpacaHeldOrderStatus: AlpacaOrderStatus.Held = AlpacaOrderStatus.Held

export const isAlpacaHeldOrderStatus = (status: AlpacaOrderStatus): boolean => status === AlpacaOrderStatus.Held

export const isAlpacaPendingCancelOrderStatus = (status: AlpacaOrderStatus): boolean =>
  status === AlpacaOrderStatus.PendingCancel

export const isAlpacaPendingReplaceOrderStatus = (status: AlpacaOrderStatus): boolean =>
  status === AlpacaOrderStatus.PendingReplace

export const isAlpacaWorkingLegStatus = (status: AlpacaOrderStatus): boolean =>
  status === AlpacaOrderStatus.New || status === AlpacaOrderStatus.Accepted || status === AlpacaOrderStatus.Held

export const isAlpacaActiveRawOrderStatus = (status: AlpacaOrderStatus): boolean =>
  status === AlpacaOrderStatus.New ||
  status === AlpacaOrderStatus.PartiallyFilled ||
  status === AlpacaOrderStatus.Accepted

export const alpacaProtectionActivity = (status: AlpacaOrderStatus) =>
  isAlpacaActiveRawOrderStatus(status) ? 'WORKING' : isAlpacaHeldOrderStatus(status) ? 'HELD' : 'INACTIVE'
