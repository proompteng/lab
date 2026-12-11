import { equityClockSession } from '../equity-hours'
import { instrumentMarket, MarketKind, validateInstrumentOrder, InstrumentError } from '../instruments'
import { currentEntryMarketEnabled } from './trading-scope'
import { quantityFromDecimal, quantityScale } from '../quantity'
import { orderPriceBoundaryMicros, orderRequestBody } from '../broker/alpaca-mutations/decisions'
import { Cause, Effect, Result } from 'effect'

import {
  AccountStatus,
  AssetReadPurpose,
  OrderClass as BrokerOrderClass,
  OrderSide as BrokerOrderSide,
  OrderType as BrokerOrderType,
  type Account,
  type AssetObservation,
  type AccountConfigurationObservation,
  type BrokerReadShape,
  type Order,
  type Position,
} from '../broker/alpaca/model'
import { ReplaceOrderError, ReplaceOrderErrorKind, type ReplaceStopOrderInput } from '../broker/alpaca/client'
import { StopReplaceHttpRecoveryAction } from '../broker/alpaca/replace-order'
import {
  BrokerMutationError,
  MutationOperation,
  invalidRequest,
  type BrokerMutationShape,
} from '../broker/alpaca-mutations/model'
import { canonicalHashV1Result } from '../hash'
import { submittedBrokerOrderCount, OrderSide as IntentOrderSide, type Intent } from './contracts'
import type { Policy } from '../risk'
import type { CachedBrokerState } from './broker-state-cache'
import {
  BrokerAccess,
  makeExecutionAuthority,
  type ExecutionCapitalLimits,
  type ExecutionAuthority,
  type ExecutionAuthorityConstructionFailure,
  type GrantedCapitalAuthority,
  type PersistedCapitalGrant,
  type MutationExecutionAuthority,
} from './authority'

import { SubmissionDenialReason } from './submission-denial'
import { cryptoTakerFeeBps, effectiveCryptoFeeTier, type CryptoTakerFeeBps } from '../broker/crypto-fees'

/** Existing long positions may exit through the normal ownership, risk and capital checks. */
export const currentSubmissionMarketAllowed = (intent: Pick<Intent, 'symbol' | 'side'>): boolean =>
  currentEntryMarketEnabled(instrumentMarket(intent.symbol)) || intent.side === IntentOrderSide.Sell

export type PersistedGrantExecutionAuthority = MutationExecutionAuthority & {
  readonly capitalAuthority: GrantedCapitalAuthority & { readonly persistedGrant: PersistedCapitalGrant }
}

export const isPersistedGrantExecutionAuthority = (
  authority: MutationExecutionAuthority | ExecutionAuthority,
): authority is PersistedGrantExecutionAuthority =>
  authority.brokerAccess === BrokerAccess.Mutation && authority.capitalAuthority.persistedGrant !== undefined

export type IntentAuthorityBindingFailure =
  | {
      readonly _tag: 'IntentAccountMismatch'
      readonly expected: string
      readonly observed: string
    }
  | {
      readonly _tag: 'IntentStrategyMismatch'
      readonly expected: string
      readonly observed: string
    }
  | {
      readonly _tag: 'IntentAuthorityGenerationMismatch'
      readonly expected: string
      readonly observed: string
    }

export type ExecutionCapitalLimitFailure =
  | IntentAuthorityBindingFailure
  | {
      readonly _tag: 'BrokerStateObservationInvalid'
      readonly observedAt: string
    }
  | {
      readonly _tag: 'BrokerStateObservationInFuture'
      readonly observedAt: string
      readonly evaluatedAt: string
    }
  | {
      readonly _tag: 'BrokerStateStale'
      readonly oldestObservedAt: string
      readonly evaluatedAt: string
      readonly maxAgeMs: number
    }
  | {
      readonly _tag: 'BrokerAccountMismatch'
      readonly expected: string
      readonly observed: string
    }
  | {
      readonly _tag: 'BrokerAccountUnavailable'
      readonly status: AccountStatus
      readonly accountBlocked: boolean
      readonly tradingBlocked: boolean
      readonly tradeSuspendedByUser: boolean
    }
  | {
      readonly _tag: 'BrokerPositionAccountMismatch'
      readonly expected: string
      readonly observed: string
      readonly symbol: string
    }
  | {
      readonly _tag: 'BrokerOrderAccountMismatch'
      readonly expected: string
      readonly observed: string
      readonly brokerOrderId: string
    }
  | {
      readonly _tag: 'OpenOrderNotionalUnavailable'
      readonly brokerOrderId: string
      readonly symbol: string
    }
  | {
      readonly _tag: 'OpenOrderMarketPriceUnbounded'
      readonly brokerOrderId: string
      readonly symbol: string
    }
  | {
      readonly _tag: 'OpenOrderQuantityUnavailable'
      readonly brokerOrderId: string
      readonly symbol: string
    }
  | {
      readonly _tag: 'OpenOrderQuantityInvalid'
      readonly brokerOrderId: string
      readonly symbol: string
      readonly quantityAtoms: string
      readonly filledQuantityAtoms: string
    }
  | {
      readonly _tag: 'OrderNotionalLimitExceeded'
      readonly limitMicros: string
      readonly proposedMicros: string
    }
  | {
      readonly _tag: 'BuyingPowerExceeded'
      readonly availableMicros: string
      readonly proposedMicros: string
    }
  | {
      readonly _tag: 'PositionNotionalLimitExceeded'
      readonly symbol: string
      readonly limitMicros: string
      readonly projectedMicros: string
    }
  | {
      readonly _tag: 'GrossNotionalLimitExceeded'
      readonly limitMicros: string
      readonly projectedMicros: string
    }
  | {
      readonly _tag: 'NetExposureLimitExceeded'
      readonly limitMicros: string
      readonly projectedMicros: string
    }
  | {
      readonly _tag: 'DailyTradedNotionalLimitExceeded'
      readonly limitMicros: string
      readonly projectedMicros: string
    }
  | {
      readonly _tag: 'DailyLossLimitExceeded'
      readonly limitMicros: string
      readonly observedMicros: string
    }
  | {
      readonly _tag: 'DrawdownLimitExceeded'
      readonly limitMicros: string
      readonly observedMicros: string
    }
  | {
      readonly _tag: 'OpenOrderLimitExceeded'
      readonly limit: number
      readonly observed: number
    }
  | {
      readonly _tag: 'BrokerPositionSnapshotChanged'
      readonly beforeHash: string
      readonly afterHash: string
    }
  | {
      readonly _tag: 'BrokerPositionSnapshotInvalid'
      readonly cause: unknown
    }
  | {
      readonly _tag: 'BrokerOpenOrderSnapshotChanged'
      readonly beforeHash: string
      readonly afterHash: string
    }
  | {
      readonly _tag: 'BrokerOpenOrderSnapshotInvalid'
      readonly cause: unknown
    }
  | {
      readonly _tag: 'IncreasingSellUnsupported'
      readonly symbol: string
      readonly currentQuantityAtoms: string
      readonly projectedQuantityAtoms: string
    }
  | {
      readonly _tag: 'CloseOnlyOrderNotReducing'
      readonly symbol: string
      readonly side: IntentOrderSide
      readonly currentQuantityAtoms: string
      readonly projectedQuantityAtoms: string
    }
  | {
      readonly _tag: 'PendingSellUncovered'
      readonly symbol: string
      readonly currentQuantityAtoms: string
      readonly pendingSellQuantityAtoms: string
    }
  | {
      readonly _tag: 'BoundedBrokerOrderInvalid'
      readonly symbol: string
    }

export interface ExecutionCapitalSnapshot {
  readonly account: Account
  readonly positions: readonly Position[]
  readonly openOrders: readonly Order[]
}

export interface FinalSubmitAuthorizationFailure {
  readonly _tag: string
}

export interface FinalSubmitAuthorization {
  <A, E, R>(intent: Intent, transmit: Effect.Effect<A, E, R>): Effect.Effect<A, E | FinalSubmitAuthorizationFailure, R>
}

export interface MutationAuthorityDependencies {
  readonly brokerMutation: BrokerMutationShape
  readonly finalSubmitAuthorization: FinalSubmitAuthorization
}

export interface ExecutionBrokerSubmitSnapshot extends ExecutionCapitalSnapshot {
  readonly asset: AssetObservation
  readonly shortConfiguration?: AccountConfigurationObservation
  readonly accountObservedAt: string
  readonly positionsObservedAt: string
  readonly ordersObservedAt: string
  readonly positionsConfirmedAt: string
  readonly ordersConfirmedAt: string
}

export interface ExecutionCapitalLimitContext {
  readonly closeOnly: boolean
  readonly maxBrokerStateAgeMs: number
  readonly maxNetExposureMicros: string
  readonly currentDailyTradedNotionalMicros: string
  readonly maxDailyTradedNotionalMicros: string | null
  readonly peakEquityMicros: string
  readonly maxDrawdownMicros: string
  readonly hardCloseLimits?: Pick<ExecutionCapitalLimits, 'maxOrderNotionalMicros' | 'maxDailyLossMicros'>
}

const absolute = (value: bigint): bigint => (value < 0n ? -value : value)
const microsPerUnit = 1_000_000_000n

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
    .sort((left, right) => left.symbol.localeCompare(right.symbol))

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

const validateStableOpenOrderSnapshot = (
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

const signedIntentNotional = (intent: Intent, notional: bigint): bigint =>
  intent.side === IntentOrderSide.Buy ? notional : -notional

export const boundedBrokerOrderNotional = (intent: Intent): Result.Result<bigint, ExecutionCapitalLimitFailure> => {
  const price = orderPriceBoundaryMicros(intent)
  if (Result.isFailure(price)) {
    return Result.fail({
      _tag: 'BoundedBrokerOrderInvalid',
      symbol: intent.symbol,
    })
  }
  return Result.succeed((BigInt(intent.quantityAtoms) * price.success + quantityScale - 1n) / quantityScale)
}

const orderHasUnboundedExecutionPrice = (order: Order): boolean =>
  order.notionalMicros === undefined &&
  order.quantityAtoms !== undefined &&
  order.limitPriceMicros === undefined &&
  (order.orderType === BrokerOrderType.Stop || order.orderType === BrokerOrderType.TrailingStop)

const signedOrderNotional = (order: Order): Result.Result<bigint, ExecutionCapitalLimitFailure> => {
  const remainingQuantity = unfilledOrderQuantity(order)
  if (Result.isFailure(remainingQuantity)) return Result.fail(remainingQuantity.failure)
  if (orderHasUnboundedExecutionPrice(order)) {
    return Result.fail({
      _tag: 'OpenOrderNotionalUnavailable',
      brokerOrderId: order.brokerOrderId,
      symbol: order.symbol,
    })
  }
  if (remainingQuantity.success === undefined) {
    if (order.notionalMicros !== undefined) {
      const notional = absolute(BigInt(order.notionalMicros))
      return Result.succeed(order.side === BrokerOrderSide.Buy ? notional : -notional)
    }
    return Result.fail({
      _tag: 'OpenOrderNotionalUnavailable',
      brokerOrderId: order.brokerOrderId,
      symbol: order.symbol,
    })
  }
  if (order.notionalMicros !== undefined && order.quantityAtoms !== undefined) {
    const originalNotional = absolute(BigInt(order.notionalMicros))
    const originalQuantity = BigInt(order.quantityAtoms)
    const notional = (originalNotional * remainingQuantity.success + originalQuantity - 1n) / originalQuantity
    return Result.succeed(order.side === BrokerOrderSide.Buy ? notional : -notional)
  }
  const quantityMarketRemainder =
    order.orderType === BrokerOrderType.Market &&
    order.notionalMicros === undefined &&
    order.limitPriceMicros === undefined &&
    order.stopPriceMicros === undefined
  if (quantityMarketRemainder) {
    // A quantity-based market sell cannot increase long-only exposure. Give it no exposure-reduction credit until
    // it fills; pending-sell quantity coverage is verified separately against the broker position snapshot.
    if (order.side === BrokerOrderSide.Sell) return Result.succeed(0n)
    return Result.fail({
      _tag: 'OpenOrderMarketPriceUnbounded',
      brokerOrderId: order.brokerOrderId,
      symbol: order.symbol,
    })
  }
  const prices = [order.limitPriceMicros, order.stopPriceMicros, order.filledAveragePriceMicros]
    .filter((price): price is string => price !== undefined)
    .map((price) => absolute(BigInt(price)))
  if (prices.length === 0) {
    return Result.fail({
      _tag: 'OpenOrderNotionalUnavailable',
      brokerOrderId: order.brokerOrderId,
      symbol: order.symbol,
    })
  }
  const conservativePrice =
    order.side === BrokerOrderSide.Buy
      ? prices.reduce((maximum, price) => (price > maximum ? price : maximum))
      : prices.reduce((minimum, price) => (price < minimum ? price : minimum))
  const numerator = remainingQuantity.success * conservativePrice
  const notional = (numerator + microsPerUnit - 1n) / microsPerUnit
  return Result.succeed(order.side === BrokerOrderSide.Buy ? notional : -notional)
}

const unfilledOrderQuantity = (
  order: Order,
): Result.Result<
  bigint | undefined,
  Extract<ExecutionCapitalLimitFailure, { readonly _tag: 'OpenOrderQuantityUnavailable' | 'OpenOrderQuantityInvalid' }>
> => {
  if (order.quantityAtoms === undefined) return Result.succeed(undefined)
  const quantity = BigInt(order.quantityAtoms)
  const filled = BigInt(order.filledQuantityAtoms)
  if (quantity <= 0n || filled < 0n || filled > quantity) {
    return Result.fail({
      _tag: 'OpenOrderQuantityInvalid',
      brokerOrderId: order.brokerOrderId,
      symbol: order.symbol,
      quantityAtoms: order.quantityAtoms,
      filledQuantityAtoms: order.filledQuantityAtoms,
    })
  }
  return Result.succeed(quantity - filled)
}

export const priceOpenOrders = (
  openOrders: readonly Order[],
): Result.Result<ReadonlyMap<string, bigint>, ExecutionCapitalLimitFailure> => {
  const notionals = new Map<string, bigint>()
  for (const order of openOrders) {
    const notional = signedOrderNotional(order)
    if (Result.isFailure(notional)) return Result.fail(notional.failure)
    notionals.set(order.brokerOrderId, notional.success)
  }
  return Result.succeed(notionals)
}

const ocoOrderGroupKey = (
  order: Pick<Order, 'brokerOrderId' | 'orderClass' | 'parentBrokerOrderId'>,
): string | undefined =>
  order.parentBrokerOrderId !== undefined
    ? order.parentBrokerOrderId
    : order.orderClass === BrokerOrderClass.OneCancelsOther
      ? order.brokerOrderId
      : undefined

const sumGroupedWorstCase = (
  entries: readonly { readonly group: string | undefined; readonly amount: bigint }[],
): bigint => {
  const byGroup = new Map<string, bigint>()
  let ungrouped = 0n
  for (const { group, amount } of entries) {
    if (group === undefined) {
      ungrouped += amount
    } else {
      const current = byGroup.get(group) ?? 0n
      if (amount > current) byGroup.set(group, amount)
    }
  }
  let total = ungrouped
  for (const value of byGroup.values()) total += value
  return total
}

const symbolQuantityEnvelopeAfterPendingOrders = (
  intent: Intent,
  snapshot: ExecutionCapitalSnapshot,
): Result.Result<
  {
    readonly beforeIntentMinimumMicros: bigint
    readonly beforeIntentMaximumMicros: bigint
    readonly afterIntentMinimumMicros: bigint
    readonly afterIntentMaximumMicros: bigint
  },
  Extract<ExecutionCapitalLimitFailure, { readonly _tag: 'OpenOrderQuantityUnavailable' | 'OpenOrderQuantityInvalid' }>
> => {
  const currentQuantityAtoms = snapshot.positions
    .filter((position) => position.symbol === intent.symbol)
    .reduce((total, position) => total + BigInt(position.quantityAtoms), 0n)
  const pendingBuys: { readonly group: string | undefined; readonly amount: bigint }[] = []
  const pendingSells: { readonly group: string | undefined; readonly amount: bigint }[] = []
  for (const order of snapshot.openOrders.filter((candidate) => candidate.symbol === intent.symbol)) {
    const remaining = unfilledOrderQuantity(order)
    if (Result.isFailure(remaining)) return Result.fail(remaining.failure)
    if (remaining.success === undefined) {
      return Result.fail({
        _tag: 'OpenOrderQuantityUnavailable',
        brokerOrderId: order.brokerOrderId,
        symbol: order.symbol,
      })
    }
    const entry = { group: ocoOrderGroupKey(order), amount: remaining.success }
    if (order.side === BrokerOrderSide.Buy) pendingBuys.push(entry)
    else pendingSells.push(entry)
  }
  const beforeIntentMinimumMicros = currentQuantityAtoms - sumGroupedWorstCase(pendingSells)
  const beforeIntentMaximumMicros = currentQuantityAtoms + sumGroupedWorstCase(pendingBuys)
  const signedIntentQuantityAtoms =
    intent.side === IntentOrderSide.Buy ? BigInt(intent.quantityAtoms) : -BigInt(intent.quantityAtoms)
  return Result.succeed({
    beforeIntentMinimumMicros,
    beforeIntentMaximumMicros,
    afterIntentMinimumMicros: beforeIntentMinimumMicros + signedIntentQuantityAtoms,
    afterIntentMaximumMicros: beforeIntentMaximumMicros + signedIntentQuantityAtoms,
  })
}

export const validatePendingSellCoverage = (
  snapshot: ExecutionCapitalSnapshot,
): Result.Result<
  void,
  Extract<
    ExecutionCapitalLimitFailure,
    | { readonly _tag: 'OpenOrderQuantityUnavailable' }
    | { readonly _tag: 'OpenOrderQuantityInvalid' }
    | { readonly _tag: 'PendingSellUncovered' }
  >
> => {
  const currentBySymbol = new Map<string, bigint>()
  for (const position of snapshot.positions) {
    currentBySymbol.set(position.symbol, (currentBySymbol.get(position.symbol) ?? 0n) + BigInt(position.quantityAtoms))
  }
  const pendingSellsBySymbol = new Map<string, { readonly group: string | undefined; readonly amount: bigint }[]>()
  for (const order of snapshot.openOrders.filter((candidate) => candidate.side === BrokerOrderSide.Sell)) {
    const remaining = unfilledOrderQuantity(order)
    if (Result.isFailure(remaining)) return Result.fail(remaining.failure)
    if (remaining.success === undefined) {
      return Result.fail({
        _tag: 'OpenOrderQuantityUnavailable',
        brokerOrderId: order.brokerOrderId,
        symbol: order.symbol,
      })
    }
    const entries = pendingSellsBySymbol.get(order.symbol) ?? []
    entries.push({ group: ocoOrderGroupKey(order), amount: remaining.success })
    pendingSellsBySymbol.set(order.symbol, entries)
  }
  for (const [symbol, entries] of pendingSellsBySymbol) {
    const pendingSellQuantity = sumGroupedWorstCase(entries)
    const currentQuantity = currentBySymbol.get(symbol) ?? 0n
    if (pendingSellQuantity > currentQuantity) {
      return Result.fail({
        _tag: 'PendingSellUncovered',
        symbol,
        currentQuantityAtoms: currentQuantity.toString(),
        pendingSellQuantityAtoms: pendingSellQuantity.toString(),
      })
    }
  }
  return Result.succeed(undefined)
}

interface PendingSymbolExposure {
  readonly buyMicros: bigint
  readonly sellMicros: bigint
}

const emptyPendingSymbolExposure: PendingSymbolExposure = { buyMicros: 0n, sellMicros: 0n }

export const maximumAbsoluteExposureAcrossPendingFills = (
  currentMicros: bigint,
  pending: PendingSymbolExposure,
  proposedMicros: bigint,
): bigint => {
  const lowerBound = currentMicros + proposedMicros - pending.sellMicros
  const upperBound = currentMicros + proposedMicros + pending.buyMicros
  return absolute(lowerBound) > absolute(upperBound) ? absolute(lowerBound) : absolute(upperBound)
}

const validateSnapshotBindings = (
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
  if (
    snapshot.account.status !== AccountStatus.Active ||
    snapshot.account.accountBlocked ||
    snapshot.account.tradingBlocked ||
    snapshot.account.tradeSuspendedByUser
  ) {
    return Result.fail({
      _tag: 'BrokerAccountUnavailable',
      status: snapshot.account.status,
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

const validateBrokerStateFreshness = (
  snapshot: ExecutionBrokerSubmitSnapshot,
  evaluatedAt: string,
  maxAgeMs: number,
): Result.Result<void, ExecutionCapitalLimitFailure> => {
  const evaluatedAtMs = Date.parse(evaluatedAt)
  if (!Number.isFinite(evaluatedAtMs)) {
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
  let oldestObservedAtMs = Date.parse(oldestObservedAt)
  if (!Number.isFinite(oldestObservedAtMs)) {
    return Result.fail({ _tag: 'BrokerStateObservationInvalid', observedAt: oldestObservedAt })
  }

  for (const observedAt of [snapshot.account.observedAt, ...observations]) {
    const observedAtMs = Date.parse(observedAt)
    if (!Number.isFinite(observedAtMs)) {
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

export const validateExecutionCapitalLimits = (
  authority: MutationExecutionAuthority,
  limits: ExecutionCapitalLimits,
  intent: Intent,
  snapshot: ExecutionCapitalSnapshot,
  proposedExposureNotional: bigint,
  proposedOrderNotional: bigint,
  openOrderNotionals: ReadonlyMap<string, bigint>,
  context: ExecutionCapitalLimitContext,
): Result.Result<void, ExecutionCapitalLimitFailure> => {
  const binding = validateIntentAuthorityBinding(authority, intent)
  if (Result.isFailure(binding)) return Result.fail(binding.failure)
  const snapshotBinding = validateSnapshotBindings(authority, snapshot)
  if (Result.isFailure(snapshotBinding)) return Result.fail(snapshotBinding.failure)
  const pendingSellCoverage = validatePendingSellCoverage(snapshot)
  if (Result.isFailure(pendingSellCoverage)) return Result.fail(pendingSellCoverage.failure)

  const prospectiveOrderCount = snapshot.openOrders.length + submittedBrokerOrderCount(intent.protection)
  if (prospectiveOrderCount > limits.maxOpenOrders) {
    return Result.fail({
      _tag: 'OpenOrderLimitExceeded',
      limit: limits.maxOpenOrders,
      observed: prospectiveOrderCount,
    })
  }

  const currentBySymbol = new Map<string, bigint>()
  for (const position of snapshot.positions) {
    currentBySymbol.set(
      position.symbol,
      (currentBySymbol.get(position.symbol) ?? 0n) + BigInt(position.marketValueMicros),
    )
  }
  const pendingEntriesBySymbol = new Map<
    string,
    {
      readonly buys: { readonly group: string | undefined; readonly amount: bigint }[]
      readonly sells: { readonly group: string | undefined; readonly amount: bigint }[]
    }
  >()
  for (const order of snapshot.openOrders) {
    const notional = openOrderNotionals.get(order.brokerOrderId)
    if (notional === undefined) {
      return Result.fail({
        _tag: 'OpenOrderNotionalUnavailable',
        brokerOrderId: order.brokerOrderId,
        symbol: order.symbol,
      })
    }
    const bucket = pendingEntriesBySymbol.get(order.symbol) ?? { buys: [], sells: [] }
    const entry = { group: ocoOrderGroupKey(order), amount: absolute(notional) }
    if (notional > 0n) bucket.buys.push(entry)
    else bucket.sells.push(entry)
    pendingEntriesBySymbol.set(order.symbol, bucket)
  }
  const pendingBySymbol = new Map<string, PendingSymbolExposure>()
  for (const [symbol, bucket] of pendingEntriesBySymbol) {
    pendingBySymbol.set(symbol, {
      buyMicros: sumGroupedWorstCase(bucket.buys),
      sellMicros: sumGroupedWorstCase(bucket.sells),
    })
  }

  const symbols = new Set([...currentBySymbol.keys(), ...pendingBySymbol.keys(), intent.symbol])
  const proposedSignedNotional = signedIntentNotional(intent, proposedExposureNotional)
  const worstCaseGross = (includeProposed: boolean): bigint => {
    let gross = 0n
    for (const symbol of symbols) {
      gross += maximumAbsoluteExposureAcrossPendingFills(
        currentBySymbol.get(symbol) ?? 0n,
        pendingBySymbol.get(symbol) ?? emptyPendingSymbolExposure,
        includeProposed && symbol === intent.symbol ? proposedSignedNotional : 0n,
      )
    }
    return gross
  }
  const pendingForIntent = pendingBySymbol.get(intent.symbol) ?? emptyPendingSymbolExposure
  const currentSymbol = maximumAbsoluteExposureAcrossPendingFills(
    currentBySymbol.get(intent.symbol) ?? 0n,
    pendingForIntent,
    0n,
  )
  const projectedSymbol = maximumAbsoluteExposureAcrossPendingFills(
    currentBySymbol.get(intent.symbol) ?? 0n,
    pendingForIntent,
    proposedSignedNotional,
  )
  const currentGross = worstCaseGross(false)
  const projectedGross = worstCaseGross(true)
  const currentNet = [...currentBySymbol.values()].reduce((total, notional) => total + notional, 0n)
  const pendingNetExposure = [...pendingBySymbol.values()].reduce(
    (total, pending) => ({
      buyMicros: total.buyMicros + pending.buyMicros,
      sellMicros: total.sellMicros + pending.sellMicros,
    }),
    emptyPendingSymbolExposure,
  )
  const currentNetExposure = maximumAbsoluteExposureAcrossPendingFills(currentNet, pendingNetExposure, 0n)
  const projectedNetExposure = maximumAbsoluteExposureAcrossPendingFills(
    currentNet,
    pendingNetExposure,
    proposedSignedNotional,
  )
  const quantityEnvelope = symbolQuantityEnvelopeAfterPendingOrders(intent, snapshot)
  if (Result.isFailure(quantityEnvelope)) return Result.fail(quantityEnvelope.failure)
  const currentQuantityAtoms = snapshot.positions
    .filter((position) => position.symbol === intent.symbol)
    .reduce((total, position) => total + BigInt(position.quantityAtoms), 0n)
  const projectedQuantityAtoms =
    currentQuantityAtoms +
    (intent.side === IntentOrderSide.Buy ? BigInt(intent.quantityAtoms) : -BigInt(intent.quantityAtoms))
  const strictlyReducingClose =
    context.closeOnly &&
    (intent.side === IntentOrderSide.Sell
      ? quantityEnvelope.success.beforeIntentMinimumMicros > 0n &&
        quantityEnvelope.success.afterIntentMinimumMicros >= 0n &&
        quantityEnvelope.success.afterIntentMaximumMicros < quantityEnvelope.success.beforeIntentMaximumMicros
      : quantityEnvelope.success.beforeIntentMaximumMicros < 0n &&
        quantityEnvelope.success.afterIntentMaximumMicros <= 0n &&
        quantityEnvelope.success.afterIntentMinimumMicros > quantityEnvelope.success.beforeIntentMinimumMicros) &&
    projectedSymbol < currentSymbol
  const exposureReducingClose = strictlyReducingClose && projectedGross < currentGross

  if (context.closeOnly && !strictlyReducingClose) {
    return Result.fail({
      _tag: 'CloseOnlyOrderNotReducing',
      symbol: intent.symbol,
      side: intent.side,
      currentQuantityAtoms: currentQuantityAtoms.toString(),
      projectedQuantityAtoms: projectedQuantityAtoms.toString(),
    })
  }

  const enforcedOrderLimit = exposureReducingClose
    ? context.hardCloseLimits?.maxOrderNotionalMicros
    : limits.maxOrderNotionalMicros
  if (enforcedOrderLimit !== undefined && proposedOrderNotional > BigInt(enforcedOrderLimit)) {
    return Result.fail({
      _tag: 'OrderNotionalLimitExceeded',
      limitMicros: enforcedOrderLimit,
      proposedMicros: proposedOrderNotional.toString(),
    })
  }
  if (
    !strictlyReducingClose &&
    intent.side === IntentOrderSide.Buy &&
    proposedOrderNotional > BigInt(snapshot.account.buyingPowerMicros)
  ) {
    return Result.fail({
      _tag: 'BuyingPowerExceeded',
      availableMicros: snapshot.account.buyingPowerMicros,
      proposedMicros: proposedOrderNotional.toString(),
    })
  }
  const openingShort =
    intent.protection?._tag === 'EquityShortBracket' &&
    !context.closeOnly &&
    intent.side === IntentOrderSide.Sell &&
    currentQuantityAtoms === 0n &&
    snapshot.openOrders.every((order) => order.symbol !== intent.symbol) &&
    instrumentMarket(intent.symbol) === MarketKind.Equity
  const collateral = (proposedOrderNotional * 3n + 1n) / 2n
  if (openingShort && collateral > BigInt(snapshot.account.buyingPowerMicros))
    return Result.fail({
      _tag: 'BuyingPowerExceeded',
      availableMicros: snapshot.account.buyingPowerMicros,
      proposedMicros: collateral.toString(),
    })
  if (intent.side === IntentOrderSide.Sell && quantityEnvelope.success.afterIntentMinimumMicros < 0n && !openingShort) {
    return Result.fail({
      _tag: 'IncreasingSellUnsupported',
      symbol: intent.symbol,
      currentQuantityAtoms: quantityEnvelope.success.beforeIntentMinimumMicros.toString(),
      projectedQuantityAtoms: quantityEnvelope.success.afterIntentMinimumMicros.toString(),
    })
  }

  if (projectedSymbol > BigInt(limits.maxPositionNotionalMicros) && projectedSymbol >= currentSymbol) {
    return Result.fail({
      _tag: 'PositionNotionalLimitExceeded',
      symbol: intent.symbol,
      limitMicros: limits.maxPositionNotionalMicros,
      projectedMicros: projectedSymbol.toString(),
    })
  }

  if (projectedGross > BigInt(limits.maxGrossNotionalMicros) && projectedGross >= currentGross) {
    return Result.fail({
      _tag: 'GrossNotionalLimitExceeded',
      limitMicros: limits.maxGrossNotionalMicros,
      projectedMicros: projectedGross.toString(),
    })
  }

  if (
    !exposureReducingClose &&
    projectedNetExposure > BigInt(context.maxNetExposureMicros) &&
    projectedNetExposure >= currentNetExposure
  ) {
    return Result.fail({
      _tag: 'NetExposureLimitExceeded',
      limitMicros: context.maxNetExposureMicros,
      projectedMicros: projectedNetExposure.toString(),
    })
  }

  const projectedDailyTradedNotional = BigInt(context.currentDailyTradedNotionalMicros) + proposedOrderNotional
  if (
    !exposureReducingClose &&
    context.maxDailyTradedNotionalMicros !== null &&
    projectedDailyTradedNotional > BigInt(context.maxDailyTradedNotionalMicros)
  ) {
    return Result.fail({
      _tag: 'DailyTradedNotionalLimitExceeded',
      limitMicros: context.maxDailyTradedNotionalMicros,
      projectedMicros: projectedDailyTradedNotional.toString(),
    })
  }

  const dailyLoss = BigInt(snapshot.account.lastEquityMicros) - BigInt(snapshot.account.equityMicros)
  const observedLoss = dailyLoss > 0n ? dailyLoss : 0n
  const enforcedDailyLossLimit = exposureReducingClose
    ? context.hardCloseLimits?.maxDailyLossMicros
    : limits.maxDailyLossMicros
  if (enforcedDailyLossLimit !== undefined && observedLoss > BigInt(enforcedDailyLossLimit)) {
    return Result.fail({
      _tag: 'DailyLossLimitExceeded',
      limitMicros: enforcedDailyLossLimit,
      observedMicros: observedLoss.toString(),
    })
  }
  const drawdown = BigInt(context.peakEquityMicros) - BigInt(snapshot.account.equityMicros)
  const observedDrawdown = drawdown > 0n ? drawdown : 0n
  if (!exposureReducingClose && observedDrawdown > BigInt(context.maxDrawdownMicros)) {
    return Result.fail({
      _tag: 'DrawdownLimitExceeded',
      limitMicros: context.maxDrawdownMicros,
      observedMicros: observedDrawdown.toString(),
    })
  }
  return Result.succeed(undefined)
}

const mutationAuthorizationError = (message: string, cause: unknown) =>
  invalidRequest({ operation: MutationOperation.Submit, message, cause })

export const confirmExecutionBrokerState = (
  cached: CachedBrokerState,
  intent: Pick<Intent, 'intentId' | 'symbol' | 'protection'>,
  brokerRead: BrokerReadShape,
): Effect.Effect<ExecutionBrokerSubmitSnapshot, BrokerMutationError> =>
  Effect.gen(function* () {
    if (brokerRead.projection === undefined)
      return yield* invalidRequest({
        operation: MutationOperation.Submit,
        message: 'broker observation projection is required for submit',
        denialReason: SubmissionDenialReason.ProjectionRequired,
      })
    const {
      positions,
      openOrders: orders,
      account,
    } = yield* brokerRead.projection
      .submissionSnapshot(intent.intentId)
      .pipe(Effect.mapError((cause) => mutationAuthorizationError('broker state confirmation failed', cause)))
    const stablePositions = validateStablePositionSnapshot(cached.state.positions, positions.value)
    if (Result.isFailure(stablePositions))
      return yield* mutationAuthorizationError('broker positions changed since reconciliation', stablePositions.failure)
    const stableOrders = validateStableOpenOrderSnapshot(cached.openOrders, orders.value)
    if (Result.isFailure(stableOrders))
      return yield* mutationAuthorizationError('broker orders changed since reconciliation', stableOrders.failure)
    if (account.value.cashMicros !== cached.state.account.cashMicros)
      return yield* mutationAuthorizationError('broker cash changed since reconciliation', {
        _tag: 'BrokerAccountSnapshotChanged',
      })
    const openingShort = intent.protection?._tag === 'EquityShortBracket'
    const fresh = brokerRead.projection.fresh
    const { asset, confirmedAccount, shortConfiguration } = yield* Effect.all(
      {
        asset: (openingShort ? fresh : brokerRead)
          .assetBySymbol(intent.symbol, AssetReadPurpose.ExecutionAuthorization)
          .pipe(Effect.mapError((cause) => mutationAuthorizationError('broker instrument confirmation failed', cause))),
        // The canonical account cut can outlive the shorter borrow eligibility window.
        confirmedAccount: openingShort
          ? fresh.account.pipe(
              Effect.mapError((cause) => mutationAuthorizationError('short account confirmation failed', cause)),
            )
          : Effect.succeed(account),
        shortConfiguration: openingShort
          ? fresh.accountConfiguration.pipe(
              Effect.mapError((cause) => mutationAuthorizationError('short configuration confirmation failed', cause)),
            )
          : Effect.void,
      },
      { concurrency: 3 },
    )
    if (
      confirmedAccount.value.id !== account.value.id ||
      confirmedAccount.value.cashMicros !== account.value.cashMicros
    )
      return yield* mutationAuthorizationError('broker account changed since reconciliation', {
        _tag: 'BrokerAccountSnapshotChanged',
      })
    return {
      asset: asset.value,
      ...(shortConfiguration === undefined ? {} : { shortConfiguration: shortConfiguration.value }),
      account: confirmedAccount.value,
      positions: positions.value,
      openOrders: orders.value,
      accountObservedAt: confirmedAccount.evidence.observedAt,
      positionsObservedAt: cached.state.positionsObservedAt,
      ordersObservedAt: cached.state.ordersObservedAt,
      positionsConfirmedAt: positions.evidence.observedAt,
      ordersConfirmedAt: orders.evidence.observedAt,
    }
  })

export type PersistedCapitalGrantRefreshFailure =
  | ExecutionAuthorityConstructionFailure
  | {
      readonly _tag: 'PersistedCapitalGrantHashMismatch'
      readonly expected: string
      readonly observed: string
    }
  | {
      readonly _tag: 'FreshAuthorityCapabilityMismatch'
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

export type BrokerSubmitValidationFailure = ExecutionCapitalLimitFailure | InstrumentError

export const validateCryptoEntryFeeCeiling = (
  intent: Intent,
  account: Account,
  maximumTakerFeeBps: CryptoTakerFeeBps | null,
  closeOnly: boolean,
  observedAt: string,
): Result.Result<void, InstrumentError> => {
  if (closeOnly || intent.side !== IntentOrderSide.Buy || instrumentMarket(intent.symbol) !== MarketKind.Crypto)
    return Result.succeed(undefined)
  const currentMaximum = cryptoTakerFeeBps(
    effectiveCryptoFeeTier(account.cryptoFeeTier, account.observedAt, observedAt),
  )
  return maximumTakerFeeBps !== null && currentMaximum <= maximumTakerFeeBps
    ? Result.succeed(undefined)
    : Result.fail(
        new InstrumentError({
          symbol: intent.symbol,
          message:
            'The current broker crypto fee bound exceeds the sealed entry estimate or its binding is unavailable',
        }),
      )
}

export const validateExecutionBrokerSubmitSnapshot = (
  authority: MutationExecutionAuthority,
  limits: ExecutionCapitalLimits,
  intent: Intent,
  snapshot: ExecutionBrokerSubmitSnapshot,
  observedAt: string,
  context: ExecutionCapitalLimitContext & { readonly maximumCryptoEntryTakerFeeBps: CryptoTakerFeeBps | null },
): Result.Result<void, BrokerSubmitValidationFailure> => {
  const snapshotFreshness = validateBrokerStateFreshness(snapshot, observedAt, context.maxBrokerStateAgeMs)
  if (Result.isFailure(snapshotFreshness)) return Result.fail(snapshotFreshness.failure)
  if (
    intent.protection !== undefined &&
    instrumentMarket(intent.symbol) === MarketKind.Equity &&
    equityClockSession(observedAt) !== 'regular'
  )
    return Result.fail(
      new InstrumentError({
        symbol: intent.symbol,
        message: 'Native equity protection requires the regular session at final transmission',
      }),
    )
  const asset = snapshot.asset
  if (
    intent.protection?._tag === 'EquityShortBracket' &&
    (context.closeOnly ||
      snapshot.account.shortingEnabled !== true ||
      snapshot.shortConfiguration?.noShorting !== false ||
      asset.equityShort?.marginable !== true ||
      asset.equityShort?.shortable !== true ||
      asset.equityShort?.easyToBorrow !== true ||
      [
        snapshot.account.observedAt,
        snapshot.accountObservedAt,
        asset.observedAt,
        snapshot.shortConfiguration?.observedAt ?? '',
      ].some((at) => {
        const age = Date.parse(observedAt) - Date.parse(at)
        return !Number.isFinite(age) || age < 0 || age >= Math.min(15_000, context.maxBrokerStateAgeMs)
      }))
  )
    return Result.fail(
      new InstrumentError({
        symbol: intent.symbol,
        message: 'Fresh account configuration and easy-to-borrow eligibility are required for a native equity short',
      }),
    )
  if (
    asset.symbol !== intent.symbol ||
    asset.requestedSymbol !== intent.symbol ||
    asset.status !== 'active' ||
    !asset.tradable ||
    (asset.assetClass === 'crypto') !== (instrumentMarket(intent.symbol) === MarketKind.Crypto)
  )
    return Result.fail(
      new InstrumentError({
        symbol: intent.symbol,
        message: 'broker instrument is unavailable or its identity differs',
      }),
    )
  const request = orderRequestBody(intent)
  if (Result.isFailure(request))
    return Result.fail(new InstrumentError({ symbol: intent.symbol, message: request.failure.message }))
  const limit = 'limit_price' in request.success ? quantityFromDecimal(request.success.limit_price) : undefined
  const stop = request.success.stop_price === undefined ? undefined : quantityFromDecimal(request.success.stop_price)
  if (limit !== undefined && Result.isFailure(limit))
    return Result.fail(
      new InstrumentError({ symbol: intent.symbol, message: 'broker limit price is outside the exact price domain' }),
    )
  if (stop !== undefined && Result.isFailure(stop))
    return Result.fail(
      new InstrumentError({ symbol: intent.symbol, message: 'broker stop price is outside the exact price domain' }),
    )
  const instrument = validateInstrumentOrder(
    {
      symbol: asset.symbol,
      market: instrumentMarket(asset.symbol),
      minimumQuantityAtoms: BigInt(asset.minimumQuantityAtoms),
      quantityIncrementAtoms: BigInt(asset.quantityIncrementAtoms),
      priceIncrementAtoms: BigInt(asset.priceIncrementAtoms),
    },
    intent,
    {
      closeOnly: context.closeOnly,
      fractionable: asset.fractionable,
      ...(limit === undefined || Result.isFailure(limit) ? {} : { limitPriceAtoms: limit.success }),
      ...(stop === undefined || Result.isFailure(stop) ? {} : { stopPriceAtoms: stop.success }),
    },
  )
  if (Result.isFailure(instrument)) return instrument
  if (
    instrumentMarket(intent.symbol) === MarketKind.Crypto &&
    (snapshot.account.cryptoStatus !== 'ACTIVE' || snapshot.account.nonMarginableBuyingPowerMicros === null)
  )
    return Result.fail(
      new InstrumentError({
        symbol: intent.symbol,
        message: 'crypto account status or cash buying power is unavailable',
      }),
    )
  const entryFees = validateCryptoEntryFeeCeiling(
    intent,
    snapshot.account,
    context.maximumCryptoEntryTakerFeeBps,
    context.closeOnly,
    observedAt,
  )
  if (Result.isFailure(entryFees)) return entryFees
  const marginEquityBuyingPower =
    instrumentMarket(intent.symbol) === MarketKind.Equity &&
    snapshot.account.shortingEnabled === true &&
    asset.equityShort?.marginable === true
  const effectiveBuyingPower = marginEquityBuyingPower
    ? BigInt(snapshot.account.buyingPowerMicros)
    : [
        snapshot.account.cashMicros,
        snapshot.account.buyingPowerMicros,
        ...(snapshot.account.nonMarginableBuyingPowerMicros === null
          ? []
          : [snapshot.account.nonMarginableBuyingPowerMicros]),
      ]
        .map(BigInt)
        .reduce((minimum, value) => (value < minimum ? value : minimum))
  const cashSnapshot = {
    ...snapshot,
    account: { ...snapshot.account, buyingPowerMicros: effectiveBuyingPower.toString() },
  }
  const requestedNotional = boundedBrokerOrderNotional(intent)
  if (Result.isFailure(requestedNotional)) return Result.fail(requestedNotional.failure)
  const openOrderNotionals = priceOpenOrders(snapshot.openOrders)
  if (Result.isFailure(openOrderNotionals)) return Result.fail(openOrderNotionals.failure)
  return validateExecutionCapitalLimits(
    authority,
    limits,
    intent,
    cashSnapshot,
    BigInt(intent.notionalLimitMicros),
    requestedNotional.success,
    openOrderNotionals.success,
    context,
  )
}

export const makeAuthorityGuardedBrokerMutation = (
  authority: MutationExecutionAuthority,
  dependencies: MutationAuthorityDependencies,
): BrokerMutationShape => {
  const transmit = (intent: Intent) =>
    dependencies
      .finalSubmitAuthorization(intent, dependencies.brokerMutation.submit(intent))
      .pipe(
        Effect.catchCause((failure) =>
          Effect.failCause(
            Cause.map(failure, (cause) =>
              cause instanceof BrokerMutationError
                ? cause
                : mutationAuthorizationError('final broker submit authorization failed', cause),
            ),
          ),
        ),
      )
  const submit = (intent: Intent) => {
    const binding = validateIntentAuthorityBinding(authority, intent)
    if (Result.isFailure(binding)) {
      return Effect.fail(
        mutationAuthorizationError('intent is not bound to the active execution authority', binding.failure),
      )
    }
    if (!currentSubmissionMarketAllowed(intent))
      return Effect.fail(
        mutationAuthorizationError(
          'crypto entries are disabled',
          new InstrumentError({
            symbol: intent.symbol,
            message: 'Current trading scope permits equity entries only',
          }),
        ),
      )
    return transmit(intent)
  }

  const brokerReplaceStopOrder = dependencies.brokerMutation.replaceStopOrder
  const replaceStopOrder =
    brokerReplaceStopOrder === undefined
      ? undefined
      : (input: ReplaceStopOrderInput) => {
          if (instrumentMarket(input.request.symbol) !== MarketKind.Equity) {
            return Effect.fail(
              new ReplaceOrderError({
                kind: ReplaceOrderErrorKind.InvalidRequest,
                recoveryAction: StopReplaceHttpRecoveryAction.FatalContract,
                message: `atomic stop-leg replace is only supported for equities (got ${input.request.symbol})`,
                retryable: false,
                sentToBroker: false,
                brokerOrderId: input.request.brokerOrderId,
              }),
            )
          }
          return brokerReplaceStopOrder(input)
        }

  return {
    submit,
    cancel: dependencies.brokerMutation.cancel,
    ...(replaceStopOrder === undefined ? {} : { replaceStopOrder }),
    ...(dependencies.brokerMutation.orderById === undefined
      ? {}
      : { orderById: dependencies.brokerMutation.orderById }),
    ...(dependencies.brokerMutation.orderByClientId === undefined
      ? {}
      : { orderByClientId: dependencies.brokerMutation.orderByClientId }),
  }
}
