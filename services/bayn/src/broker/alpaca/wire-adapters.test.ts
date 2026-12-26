import { describe, expect, test } from 'bun:test'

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
} from './model'
import {
  alpacaAccountStatusToContract,
  alpacaHeldOrderStatus,
  alpacaOrderSideToContract,
  alpacaOrderStatusToContract,
  alpacaOrderTypeToContract,
  alpacaTimeInForceToContract,
  contractAccountStatusToAlpaca,
  contractOrderSideToAlpaca,
  contractOrderStatusToAlpaca,
  contractOrderTypeToAlpaca,
  contractTimeInForceToAlpaca,
  isAlpacaActiveRawOrderStatus,
  isAlpacaHeldOrderStatus,
  isAlpacaPendingCancelOrderStatus,
  isAlpacaPendingReplaceOrderStatus,
  isAlpacaWorkingLegStatus,
  isUnboundedAlpacaOrderType,
  toContractAccountStatus,
} from './wire-adapters'

describe('Alpaca wire enum adapters', () => {
  test('translates account statuses exhaustively and enforces account flags', () => {
    expect(alpacaAccountStatusToContract(AlpacaAccountStatus.Active)).toBe(ContractAccountStatus.Active)
    expect(alpacaAccountStatusToContract(AlpacaAccountStatus.AccountClosed)).toBe(ContractAccountStatus.Closed)
    for (const status of Object.values(AlpacaAccountStatus)) {
      if (status === AlpacaAccountStatus.Active || status === AlpacaAccountStatus.AccountClosed) continue
      expect(alpacaAccountStatusToContract(status)).toBe(ContractAccountStatus.Restricted)
    }
    expect(
      toContractAccountStatus({
        status: AlpacaAccountStatus.Active,
        accountBlocked: false,
        tradingBlocked: false,
        tradeSuspendedByUser: false,
      }),
    ).toBe(ContractAccountStatus.Active)
    expect(
      toContractAccountStatus({
        status: AlpacaAccountStatus.Active,
        accountBlocked: true,
        tradingBlocked: false,
        tradeSuspendedByUser: false,
      }),
    ).toBe(ContractAccountStatus.Restricted)
    expect(contractAccountStatusToAlpaca(ContractAccountStatus.Active)).toBe(AlpacaAccountStatus.Active)
    expect(contractAccountStatusToAlpaca(ContractAccountStatus.Closed)).toBe(AlpacaAccountStatus.AccountClosed)
  })

  test('round-trips order sides, order types, and time in force cleanly', () => {
    for (const side of Object.values(ContractOrderSide)) {
      expect(alpacaOrderSideToContract(contractOrderSideToAlpaca(side))).toBe(side)
    }
    expect(alpacaOrderSideToContract(AlpacaOrderSide.Buy)).toBe(ContractOrderSide.Buy)
    expect(alpacaOrderSideToContract(AlpacaOrderSide.Sell)).toBe(ContractOrderSide.Sell)
    for (const orderType of Object.values(ContractOrderType)) {
      expect(alpacaOrderTypeToContract(contractOrderTypeToAlpaca(orderType))).toBe(orderType)
    }
    expect(alpacaOrderTypeToContract(AlpacaOrderType.Stop)).toBeUndefined()
    expect(alpacaOrderTypeToContract(AlpacaOrderType.TrailingStop)).toBeUndefined()
    expect(isUnboundedAlpacaOrderType(AlpacaOrderType.Stop)).toBe(true)
    expect(isUnboundedAlpacaOrderType(AlpacaOrderType.TrailingStop)).toBe(true)
    expect(isUnboundedAlpacaOrderType(AlpacaOrderType.Limit)).toBe(false)

    for (const tif of Object.values(ContractTimeInForce)) {
      expect(alpacaTimeInForceToContract(contractTimeInForceToAlpaca(tif))).toBe(tif)
    }
    expect(alpacaTimeInForceToContract(AlpacaTimeInForce.Opening)).toBeUndefined()
    expect(alpacaTimeInForceToContract(AlpacaTimeInForce.Closing)).toBeUndefined()
  })

  test('round-trips lifecycle order statuses and preserves fine-grained Alpaca sub-state predicates', () => {
    const roundTrippable = Object.values(ContractOrderStatus).filter(
      (status): status is Exclude<ContractOrderStatus, ContractOrderStatus.Pending> =>
        status !== ContractOrderStatus.Pending,
    )
    for (const status of roundTrippable) {
      expect(alpacaOrderStatusToContract(contractOrderStatusToAlpaca(status))).toBe(status)
    }
    expect(alpacaOrderStatusToContract(AlpacaOrderStatus.Held)).toBe(ContractOrderStatus.Pending)
    expect(alpacaOrderStatusToContract(AlpacaOrderStatus.Accepted)).toBe(ContractOrderStatus.Pending)
    expect(alpacaOrderStatusToContract(AlpacaOrderStatus.PendingCancel)).toBe(ContractOrderStatus.Pending)
    expect(alpacaOrderStatusToContract(AlpacaOrderStatus.PendingReplace)).toBe(ContractOrderStatus.Pending)

    expect(isAlpacaHeldOrderStatus(alpacaHeldOrderStatus)).toBe(true)
    expect(isAlpacaHeldOrderStatus(AlpacaOrderStatus.New)).toBe(false)
    expect(isAlpacaPendingCancelOrderStatus(AlpacaOrderStatus.PendingCancel)).toBe(true)
    expect(isAlpacaPendingReplaceOrderStatus(AlpacaOrderStatus.PendingReplace)).toBe(true)
    expect(isAlpacaWorkingLegStatus(AlpacaOrderStatus.New)).toBe(true)
    expect(isAlpacaWorkingLegStatus(AlpacaOrderStatus.Accepted)).toBe(true)
    expect(isAlpacaWorkingLegStatus(AlpacaOrderStatus.Held)).toBe(true)
    expect(isAlpacaWorkingLegStatus(AlpacaOrderStatus.PendingReplace)).toBe(false)
    expect(isAlpacaActiveRawOrderStatus(AlpacaOrderStatus.New)).toBe(true)
    expect(isAlpacaActiveRawOrderStatus(AlpacaOrderStatus.PartiallyFilled)).toBe(true)
    expect(isAlpacaActiveRawOrderStatus(AlpacaOrderStatus.Accepted)).toBe(true)
    expect(isAlpacaActiveRawOrderStatus(AlpacaOrderStatus.Held)).toBe(false)
  })
})
