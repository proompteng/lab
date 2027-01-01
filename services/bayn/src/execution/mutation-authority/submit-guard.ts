import { Cause, Effect, Result } from 'effect'

import { ReplaceOrderError, ReplaceOrderErrorKind, type ReplaceStopOrderInput } from '../../broker/alpaca/client'
import { fastAccountReadersFor } from '../../broker/alpaca/http'
import { AssetReadPurpose, type BrokerReadShape } from '../../broker/alpaca/model'
import { StopReplaceHttpRecoveryAction } from '../../broker/alpaca/replace-order'
import { orderRequestBody } from '../../broker/alpaca-mutations/decisions'
import {
  BrokerMutationError,
  MutationOperation,
  invalidRequest,
  type BrokerMutationShape,
} from '../../broker/alpaca-mutations/model'
import type { CryptoTakerFeeBps } from '../../broker/crypto-fees'
import { equityClockSession } from '../../equity-hours'
import { InstrumentError, MarketKind, instrumentMarket, validateInstrumentOrder } from '../../instruments'
import { parseUtcMillis } from '../../time'
import { quantityFromDecimal } from '../../quantity'
import type { ExecutionCapitalLimits, MutationExecutionAuthority } from '../authority'
import type { CachedBrokerState } from '../broker-state-cache'
import type { Intent } from '../contracts'
import { SubmissionDenialReason } from '../submission-denial'
import {
  validateBrokerStateFreshness,
  validateIntentAuthorityBinding,
  validateSnapshotBindings,
  validateStableOpenOrderSnapshot,
  validateStablePositionSnapshot,
} from './binding'
import type {
  BrokerSubmitValidationFailure,
  ExecutionBrokerSubmitSnapshot,
  ExecutionCapitalLimitContext,
  MutationAuthorityDependencies,
} from './types'
import { validateExecutionCapitalLimits, type ExecutionCapitalPricing } from './evaluation'
import { currentSubmissionMarketAllowed, validateCryptoEntryFeeCeiling } from './market-scope'
import { boundedBrokerOrderNotional, priceOpenOrders } from './order-pricing'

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
    const openingShort = intent.protection?._tag === 'EquityShortBracket'
    const fresh = brokerRead.projection.fresh
    const fastReaders = fastAccountReadersFor(brokerRead)
    const {
      snapshot: { positions, openOrders: orders, account },
      asset,
      freshShortAccount,
      shortConfiguration,
    } = yield* Effect.all(
      {
        snapshot: brokerRead.projection
          .submissionSnapshot(intent.intentId)
          .pipe(Effect.mapError((cause) => mutationAuthorizationError('broker state confirmation failed', cause))),
        asset: fresh
          .assetBySymbol(intent.symbol, AssetReadPurpose.ExecutionAuthorization)
          .pipe(Effect.mapError((cause) => mutationAuthorizationError('broker instrument confirmation failed', cause))),
        // The canonical account cut can outlive the shorter borrow eligibility window.
        freshShortAccount: openingShort
          ? (fastReaders?.submitAuthorizationAccount ?? fresh.account).pipe(
              Effect.mapError((cause) => mutationAuthorizationError('short account confirmation failed', cause)),
            )
          : Effect.void,
        shortConfiguration: openingShort
          ? (fastReaders?.submitAuthorizationAccountConfiguration ?? fresh.accountConfiguration).pipe(
              Effect.mapError((cause) => mutationAuthorizationError('short configuration confirmation failed', cause)),
            )
          : Effect.void,
      },
      { concurrency: 4 },
    )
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
    const confirmedAccount = freshShortAccount ?? account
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
  // Verify bindings and regular-session eligibility before the drawdown latch so an
  // off-hours equity bracket cannot emit a halt (or cross midnight into the next day).
  const binding = validateIntentAuthorityBinding(authority, intent)
  if (Result.isFailure(binding)) return Result.fail(binding.failure)
  const snapshotBinding = validateSnapshotBindings(authority, snapshot)
  if (Result.isFailure(snapshotBinding)) return Result.fail(snapshotBinding.failure)
  if (
    intent.protection !== undefined &&
    instrumentMarket(intent.symbol) === MarketKind.Equity &&
    equityClockSession(observedAt, context.regularEquityCloseAt) !== 'regular'
  )
    return Result.fail(
      new InstrumentError({
        symbol: intent.symbol,
        message: 'Native equity protection requires the regular session at final transmission',
      }),
    )
  return validateExecutionCapitalLimits(
    authority,
    limits,
    intent,
    snapshot,
    () => priceBrokerSubmission(intent, snapshot, observedAt, context),
    context,
  )
}

const priceBrokerSubmission = (
  intent: Intent,
  snapshot: ExecutionBrokerSubmitSnapshot,
  observedAt: string,
  context: ExecutionCapitalLimitContext & { readonly maximumCryptoEntryTakerFeeBps: CryptoTakerFeeBps | null },
): Result.Result<ExecutionCapitalPricing, BrokerSubmitValidationFailure> => {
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
        const observedAtMs = parseUtcMillis(observedAt)
        const atMs = parseUtcMillis(at)
        if (observedAtMs === undefined || atMs === undefined) return true
        const age = observedAtMs - atMs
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
  if (Result.isFailure(instrument)) return Result.fail(instrument.failure)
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
  if (Result.isFailure(entryFees)) return Result.fail(entryFees.failure)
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
  const requestedNotional = boundedBrokerOrderNotional(intent)
  if (Result.isFailure(requestedNotional)) return Result.fail(requestedNotional.failure)
  const openOrderNotionals = priceOpenOrders(snapshot.openOrders)
  if (Result.isFailure(openOrderNotionals)) return Result.fail(openOrderNotionals.failure)
  return Result.succeed({
    proposedExposureNotional: BigInt(intent.notionalLimitMicros),
    proposedOrderNotional: requestedNotional.success,
    openOrderNotionals: openOrderNotionals.success,
    buyingPowerMicros: effectiveBuyingPower.toString(),
  })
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
