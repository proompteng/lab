import { Result } from 'effect'

import type { Order, Position } from '../../broker/alpaca/model'
import { alpacaAccountStatusToContract } from '../../broker/alpaca/wire-adapters'
import { canonicalHashV1Result } from '../../hash'
import { parseUtcMillis } from '../../time'
import type { Policy } from '../../risk'
import {
  BrokerAccess,
  makeExecutionAuthority,
  type ExecutionAuthority,
  type ExecutionCapitalLimits,
  type GrantedCapitalAuthority,
  type MutationExecutionAuthority,
} from '../authority'
import { AccountStatus, type Intent } from '../contracts'
import type {
  ExecutionBrokerSubmitSnapshot,
  ExecutionCapitalLimitFailure,
  ExecutionCapitalSnapshot,
  IntentAuthorityBindingFailure,
  PersistedCapitalGrantRefreshFailure,
  PersistedGrantExecutionAuthority,
} from './types'
import { compareCodePoint } from '../../compare'

export const isPersistedGrantExecutionAuthority = (
  authority: MutationExecutionAuthority | ExecutionAuthority,
): authority is PersistedGrantExecutionAuthority =>
  authority.brokerAccess === BrokerAccess.Mutation && authority.capitalAuthority.persistedGrant !== undefined

export const executionCapitalLimitsFromPolicy = (policy: Policy): ExecutionCapitalLimits => ({
  maxGrossNotionalMicros: policy.maxGrossExposureMicros,
  maxOrderNotionalMicros: policy.maxOrderNotionalMicros,
  maxPositionNotionalMicros: policy.maxSymbolExposureMicros,
  maxDailyLossMicros: policy.maxDailyLossMicros,
  maxOpenOrders: policy.maxOpenOrders,
})

const minimumMicros = (left: string, right: string): string => {
  const leftMicros = BigInt(left)
  const rightMicros = BigInt(right)
  return (leftMicros < rightMicros ? leftMicros : rightMicros).toString()
}

export const constrainExecutionCapitalLimits = (
  policyLimits: ExecutionCapitalLimits,
  grantLimits: ExecutionCapitalLimits,
): ExecutionCapitalLimits => ({
  maxGrossNotionalMicros: minimumMicros(policyLimits.maxGrossNotionalMicros, grantLimits.maxGrossNotionalMicros),
  maxOrderNotionalMicros: minimumMicros(policyLimits.maxOrderNotionalMicros, grantLimits.maxOrderNotionalMicros),
  maxPositionNotionalMicros: minimumMicros(
    policyLimits.maxPositionNotionalMicros,
    grantLimits.maxPositionNotionalMicros,
  ),
  maxDailyLossMicros: minimumMicros(policyLimits.maxDailyLossMicros, grantLimits.maxDailyLossMicros),
  maxOpenOrders: Math.min(policyLimits.maxOpenOrders, grantLimits.maxOpenOrders),
})

const positionExposureIdentity = (
  positions: readonly Pick<
    Position,
    'accountId' | 'symbol' | 'quantityAtoms' | 'averageEntryPriceMicros' | 'costBasisMicros'
  >[],
) =>
  positions
    .map((position) => ({
      accountId: position.accountId,
      symbol: position.symbol,
      quantityAtoms: position.quantityAtoms,
      averageEntryPriceMicros: position.averageEntryPriceMicros,
      costBasisMicros: position.costBasisMicros,
    }))
    .sort((left, right) => compareCodePoint(left.symbol, right.symbol))

export const validateStablePositionSnapshot = (
  before: Parameters<typeof positionExposureIdentity>[0],
  after: readonly Position[],
): Result.Result<readonly Position[], ExecutionCapitalLimitFailure> => {
  const beforeHash = canonicalHashV1Result(positionExposureIdentity(before))
  if (Result.isFailure(beforeHash)) {
    return Result.fail({ _tag: 'BrokerPositionSnapshotInvalid', cause: beforeHash.failure })
  }
  const afterHash = canonicalHashV1Result(positionExposureIdentity(after))
  if (Result.isFailure(afterHash)) {
    return Result.fail({ _tag: 'BrokerPositionSnapshotInvalid', cause: afterHash.failure })
  }
  return beforeHash.success === afterHash.success
    ? Result.succeed(after)
    : Result.fail({
        _tag: 'BrokerPositionSnapshotChanged',
        beforeHash: beforeHash.success,
        afterHash: afterHash.success,
      })
}

const openOrderExposureIdentity = (orders: readonly Order[]) =>
  orders
    .map((order) => ({
      accountId: order.accountId,
      brokerOrderId: order.brokerOrderId,
      clientOrderId: order.clientOrderId,
      parentBrokerOrderId: order.parentBrokerOrderId ?? null,
      orderClass: order.orderClass,
      symbol: order.symbol,
      side: order.side,
      orderType: order.orderType,
      timeInForce: order.timeInForce,
      extendedHours: order.extendedHours,
      quantityAtoms: order.quantityAtoms ?? null,
      notionalMicros: order.notionalMicros ?? null,
      filledQuantityAtoms: order.filledQuantityAtoms,
      filledAveragePriceMicros: order.filledAveragePriceMicros ?? null,
      limitPriceMicros: order.limitPriceMicros ?? null,
      stopPriceMicros: order.stopPriceMicros ?? null,
      status: order.status,
    }))
    .sort((left, right) =>
      left.brokerOrderId < right.brokerOrderId ? -1 : left.brokerOrderId > right.brokerOrderId ? 1 : 0,
    )

export const validateStableOpenOrderSnapshot = (
  before: readonly Order[],
  after: readonly Order[],
): Result.Result<readonly Order[], ExecutionCapitalLimitFailure> => {
  const beforeHash = canonicalHashV1Result(openOrderExposureIdentity(before))
  if (Result.isFailure(beforeHash)) {
    return Result.fail({ _tag: 'BrokerOpenOrderSnapshotInvalid', cause: beforeHash.failure })
  }
  const afterHash = canonicalHashV1Result(openOrderExposureIdentity(after))
  if (Result.isFailure(afterHash)) {
    return Result.fail({ _tag: 'BrokerOpenOrderSnapshotInvalid', cause: afterHash.failure })
  }
  return beforeHash.success === afterHash.success
    ? Result.succeed(after)
    : Result.fail({
        _tag: 'BrokerOpenOrderSnapshotChanged',
        beforeHash: beforeHash.success,
        afterHash: afterHash.success,
      })
}

const expectedAuthorityGeneration = (authority: MutationExecutionAuthority): string =>
  authority.capitalAuthority.authorityGenerationHash

export const validateIntentAuthorityBinding = (
  authority: MutationExecutionAuthority,
  intent: Intent,
): Result.Result<void, IntentAuthorityBindingFailure> => {
  if (intent.accountId !== authority.brokerIdentity.accountId) {
    return Result.fail({
      _tag: 'IntentAccountMismatch',
      expected: authority.brokerIdentity.accountId,
      observed: intent.accountId,
    })
  }
  if (intent.strategyName !== authority.strategy.name) {
    return Result.fail({
      _tag: 'IntentStrategyMismatch',
      expected: authority.strategy.name,
      observed: intent.strategyName,
    })
  }
  const expectedGeneration = expectedAuthorityGeneration(authority)
  if (intent.authorityGenerationHash !== expectedGeneration) {
    return Result.fail({
      _tag: 'IntentAuthorityGenerationMismatch',
      expected: expectedGeneration,
      observed: intent.authorityGenerationHash,
    })
  }
  return Result.succeed(undefined)
}

export const validateSnapshotBindings = (
  authority: MutationExecutionAuthority,
  snapshot: ExecutionCapitalSnapshot,
): Result.Result<void, ExecutionCapitalLimitFailure> => {
  const expectedAccountId = authority.brokerIdentity.accountId
  if (snapshot.account.id !== expectedAccountId) {
    return Result.fail({
      _tag: 'BrokerAccountMismatch',
      expected: expectedAccountId,
      observed: snapshot.account.id,
    })
  }
  const accountStatus = alpacaAccountStatusToContract(snapshot.account.status)
  if (
    accountStatus !== AccountStatus.Active ||
    snapshot.account.accountBlocked ||
    snapshot.account.tradingBlocked ||
    snapshot.account.tradeSuspendedByUser
  ) {
    return Result.fail({
      _tag: 'BrokerAccountUnavailable',
      status: accountStatus,
      accountBlocked: snapshot.account.accountBlocked,
      tradingBlocked: snapshot.account.tradingBlocked,
      tradeSuspendedByUser: snapshot.account.tradeSuspendedByUser,
    })
  }
  for (const position of snapshot.positions) {
    if (position.accountId !== expectedAccountId) {
      return Result.fail({
        _tag: 'BrokerPositionAccountMismatch',
        expected: expectedAccountId,
        observed: position.accountId,
        symbol: position.symbol,
      })
    }
  }
  for (const order of snapshot.openOrders) {
    if (order.accountId !== expectedAccountId) {
      return Result.fail({
        _tag: 'BrokerOrderAccountMismatch',
        expected: expectedAccountId,
        observed: order.accountId,
        brokerOrderId: order.brokerOrderId,
      })
    }
  }
  return Result.succeed(undefined)
}

export const validateBrokerStateFreshness = (
  snapshot: ExecutionBrokerSubmitSnapshot,
  evaluatedAt: string,
  maxAgeMs: number,
): Result.Result<void, ExecutionCapitalLimitFailure> => {
  const evaluatedAtMs = parseUtcMillis(evaluatedAt)
  if (evaluatedAtMs === undefined) {
    return Result.fail({ _tag: 'BrokerStateObservationInvalid', observedAt: evaluatedAt })
  }

  const observations = [
    snapshot.accountObservedAt,
    snapshot.positionsObservedAt,
    snapshot.ordersObservedAt,
    snapshot.positionsConfirmedAt,
    snapshot.ordersConfirmedAt,
    snapshot.asset.observedAt,
    ...snapshot.positions.map((position) => position.observedAt),
    ...snapshot.openOrders.map((order) => order.observedAt),
  ]
  let oldestObservedAt = snapshot.account.observedAt
  let oldestObservedAtMs = parseUtcMillis(oldestObservedAt)
  if (oldestObservedAtMs === undefined) {
    return Result.fail({ _tag: 'BrokerStateObservationInvalid', observedAt: oldestObservedAt })
  }

  for (const observedAt of [snapshot.account.observedAt, ...observations]) {
    const observedAtMs = parseUtcMillis(observedAt)
    if (observedAtMs === undefined) {
      return Result.fail({ _tag: 'BrokerStateObservationInvalid', observedAt })
    }
    if (observedAtMs > evaluatedAtMs) {
      return Result.fail({ _tag: 'BrokerStateObservationInFuture', observedAt, evaluatedAt })
    }
    if (observedAtMs < oldestObservedAtMs) {
      oldestObservedAt = observedAt
      oldestObservedAtMs = observedAtMs
    }
  }

  return evaluatedAtMs < oldestObservedAtMs + maxAgeMs
    ? Result.succeed(undefined)
    : Result.fail({
        _tag: 'BrokerStateStale',
        oldestObservedAt,
        evaluatedAt,
        maxAgeMs,
      })
}

export const validatePersistedCapitalGrantForSubmit = (
  captured: MutationExecutionAuthority,
  persisted: GrantedCapitalAuthority,
  observedAt: string,
): Result.Result<PersistedGrantExecutionAuthority, PersistedCapitalGrantRefreshFailure> => {
  if (!isPersistedGrantExecutionAuthority(captured)) {
    return Result.fail({ _tag: 'FreshAuthorityCapabilityMismatch' })
  }
  if (persisted.persistedGrant === undefined) {
    return Result.fail({ _tag: 'FreshAuthorityCapabilityMismatch' })
  }
  if (persisted.persistedGrant.grant.grantHash !== captured.capitalAuthority.persistedGrant.grant.grantHash) {
    return Result.fail({
      _tag: 'PersistedCapitalGrantHashMismatch' as const,
      expected: captured.capitalAuthority.persistedGrant.grant.grantHash,
      observed: persisted.persistedGrant.grant.grantHash,
    })
  }
  const constructed = makeExecutionAuthority({
    brokerIdentity: captured.brokerIdentity,
    brokerAccess: BrokerAccess.Mutation,
    capitalAuthority: persisted,
    strategy: captured.strategy,
    observedAt,
  })
  if (Result.isFailure(constructed)) return Result.fail(constructed.failure)
  return isPersistedGrantExecutionAuthority(constructed.success)
    ? Result.succeed(constructed.success)
    : Result.fail({ _tag: 'FreshAuthorityCapabilityMismatch' })
}
