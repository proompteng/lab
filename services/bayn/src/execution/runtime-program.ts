import {
  hasBreakevenRatchetProtocol,
  isJevProtocolV55OrNewer,
  isJevProtocolV60OrNewer,
  isJevProtocolV62OrNewer,
} from '../jev/protocol-features'
import { be30Config, be30ConfigForProtocol } from './be30'
import { Cause, Effect, Exit, Result } from 'effect'
import { getNextSnapshot, initialTransition, setup } from 'xstate'
import type { CryptoTakerFeeBps } from '../broker/crypto-fees'
import { instrumentMarket, MarketKind } from '../instruments'
import { IntentState, OrderSide } from './contracts'
import type { JevExitTarget } from '../jev/exit'
import { BrokerEnvironment } from '../broker/identity'
import type { VerifiedProtectionReleaseSchema } from './protection-release'

import {
  AssetReadPurpose,
  BrokerRead,
  type Account,
  type AssetObservation,
  type BrokerReadShape,
  type ReadResult,
} from '../broker/alpaca/model'
import { ReplaceOrderError, ReplaceOrderErrorKind, type ReplaceStopOrderInput } from '../broker/alpaca/client'
import { StopReplaceHttpRecoveryAction } from '../broker/alpaca/replace-order'
import { BrokerMutation, type BrokerMutationShape } from '../broker/alpaca-mutations/model'
import { unknownOutcome } from '../broker/alpaca-mutations/model'
import {
  abortRatchet,
  executeProtectionGroupBreakevenRatchet,
  type ExecuteProtectionGroupRatchetInput,
} from './breakeven-ratchet'
import type { PersistedCapitalGrantStoreShape } from '../db/persisted-capital-grant'
import type { FinalExecutionRiskContext } from '../db/reconciliation/types'
import { canonicalHashV1Result, canonicalJsonEqualV1 } from '../hash'
import type { Policy } from '../risk'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import {
  cancel,
  dryRunSubmit,
  recover,
  submit,
  submitProtectionClose,
  type PreparedProtectionClose,
} from './coordinator'
import {
  defaultOperationTimeoutMs,
  resolveSubmitLeaseDurationMs,
  selectStoredIntent,
  submitLeaseExpiresAt,
  validateStartedSubmitRiskDecision,
} from './coordinator-decisions'
import { parseUtcMillis } from '../time'
import type { Intent } from './contracts'
import {
  BrokerAccess,
  type ExecutionCapitalLimits,
  type ExecutionAuthority,
  type GrantedCapitalAuthority,
  type MutationExecutionAuthority,
} from './authority'
import { IntentStore, type IntentStoreService, type StoredIntent } from './intents/domain'
import {
  MutationEventType,
  MutationStore,
  type ExpiredEntryCancellationAdmission,
  type MutationStoreShape,
} from './mutations/model'
import {
  makeAuthorityGuardedBrokerMutation,
  constrainExecutionCapitalLimits,
  executionCapitalLimitsFromPolicy,
  confirmExecutionBrokerState,
  validateExecutionBrokerSubmitSnapshot,
  validateCryptoEntryFeeCeiling,
  validatePersistedCapitalGrantForSubmit,
  type FinalSubmitAuthorizationFailure,
  type ExecutionBrokerSubmitSnapshot,
} from './mutation-authority'
import { retryWriterAcquisition, WriterFence, WriterFenceError, type WriterFenceService } from './writer-fence'

import type { BrokerStateCache, BrokerStateVersion } from './broker-state-cache'
import { withObservedStage } from '../telemetry'

export interface ExecutionProgramDependencies {
  readonly brokerStateCache: BrokerStateCache
  readonly verifyBrokerStateVersion: (
    version: BrokerStateVersion,
    intentId: string,
    requireCryptoEntryFeeBound: boolean,
  ) => Effect.Effect<CryptoTakerFeeBps | null, FinalSubmitAuthorizationFailure>
  readonly brokerRead: BrokerReadShape
  readonly brokerMutation: BrokerMutationShape
  readonly intentStore: IntentStoreService
  readonly mutationStore: MutationStoreShape
  readonly writerFence: WriterFenceService
  readonly persistedCapitalGrants: Pick<PersistedCapitalGrantStoreShape, 'lockForSubmit' | 'read'>
  readonly riskPolicy: Policy
  readonly readFinalExecutionRiskContext: (
    observedAt: string,
    committedEntryIntentId?: string,
  ) => Effect.Effect<FinalExecutionRiskContext, FinalSubmitAuthorizationFailure>
  readonly currentUtcInstant: Effect.Effect<string, FinalSubmitAuthorizationFailure>
  /** The reviewed entry lease, checked at the final writer fence. */
  readonly entrySubmitExpiresAt?: string
  /** Close-only intents may finish recovery until this separate close lease expires. */
  readonly closeSubmitExpiresAt?: string
  readonly isCloseOnlyIntent?: (
    intentId: string,
    knownIntent?: Intent,
  ) => Effect.Effect<boolean, FinalSubmitAuthorizationFailure>
  readonly readProtectionSubmit?: (
    intentId: string,
    proofId: string,
  ) => Effect.Effect<typeof VerifiedProtectionReleaseSchema.Type | undefined, FinalSubmitAuthorizationFailure>
  /** Broker HTTP operation timeout in ms (`BAYN_OPERATION_TIMEOUT_MS`); used to derive and validate the submit lease. */
  readonly operationTimeoutMs?: number
  /** Durable in-flight submit lease TTL in ms; defaults to max(35_000, operationTimeoutMs + 5_000) and must exceed operationTimeoutMs. */
  readonly submitLeaseDurationMs?: number
  /** Under restricted (`CloseOnly`) authority, allow positive broker order matches to resolve `SUBMIT_STARTED` before lease expiry. */
  readonly allowPositiveLeaseRecovery?: boolean
}

interface FinalExecutionCapitalAuthorization {
  readonly limits: ExecutionCapitalLimits
  readonly hardCloseLimits?: Pick<ExecutionCapitalLimits, 'maxOrderNotionalMicros' | 'maxDailyLossMicros'>
  readonly persistedAuthority?: GrantedCapitalAuthority
}

const isV60Paper = (authority: MutationExecutionAuthority) => {
  const protocol = { schemaVersion: authority.strategy.parameterSchemaVersion }
  return (
    authority.brokerIdentity.environment === BrokerEnvironment.Sandbox &&
    authority.strategy.name === 'jev' &&
    (isJevProtocolV60OrNewer(protocol) || isJevProtocolV62OrNewer(protocol))
  )
}

const executionPolicyLimits = (
  authority: MutationExecutionAuthority,
  intent: Intent,
  dependencies: ExecutionProgramDependencies,
): Result.Result<ExecutionCapitalLimits, FinalSubmitAuthorizationFailure> => {
  if (dependencies.riskPolicy.schemaVersion === 'bayn.execution-risk-policy.v8' && !isV60Paper(authority)) {
    return Result.fail({ _tag: 'ExecutionRiskPolicyInvalid' as const })
  }
  const policyHash = canonicalHashV1Result(dependencies.riskPolicy)
  if (Result.isFailure(policyHash)) {
    return Result.fail({ _tag: 'ExecutionRiskPolicyInvalid' as const })
  }
  if (policyHash.success !== intent.policyHash) {
    return Result.fail({
      _tag: 'ExecutionRiskPolicyHashMismatch' as const,
      expected: intent.policyHash,
      observed: policyHash.success,
    })
  }
  if (dependencies.riskPolicy.accountId !== authority.brokerIdentity.accountId) {
    return Result.fail({
      _tag: 'ExecutionRiskPolicyAccountMismatch' as const,
      expected: authority.brokerIdentity.accountId,
      observed: dependencies.riskPolicy.accountId,
    })
  }
  return Result.succeed(executionCapitalLimitsFromPolicy(dependencies.riskPolicy))
}

const finalExecutionGrantAuthorization = (
  authority: MutationExecutionAuthority,
  intent: Intent,
  dependencies: ExecutionProgramDependencies,
): Effect.Effect<FinalExecutionCapitalAuthorization, FinalSubmitAuthorizationFailure> => {
  const policyLimits = executionPolicyLimits(authority, intent, dependencies)
  if (Result.isFailure(policyLimits)) return Effect.fail(policyLimits.failure)
  const capital = authority.capitalAuthority
  if (capital.persistedGrant === undefined) return Effect.succeed({ limits: policyLimits.success })
  const grantHash = capital.persistedGrant.grant.grantHash
  return Effect.gen(function* () {
    const persisted = yield* dependencies.persistedCapitalGrants.lockForSubmit(grantHash)
    if (persisted === undefined) {
      return yield* Effect.fail({ _tag: 'PersistedCapitalGrantMissing' as const, grantHash })
    }
    const observedAt = yield* dependencies.currentUtcInstant
    const validated = validatePersistedCapitalGrantForSubmit(authority, persisted, observedAt)
    if (Result.isFailure(validated)) return yield* Effect.fail(validated.failure)
    const grantLimits = validated.success.capitalAuthority.persistedGrant.grant.limits
    return {
      limits: constrainExecutionCapitalLimits(policyLimits.success, grantLimits),
      hardCloseLimits: grantLimits,
      persistedAuthority: persisted,
    }
  })
}

type BrokerPreflightResult =
  | {
      readonly _tag: 'Cached'
      readonly version: BrokerStateVersion
      readonly snapshot: ExecutionBrokerSubmitSnapshot
    }
  | {
      readonly _tag: 'ProtectionClose'
      readonly asset: ReadResult<AssetObservation>
    }

const runUnlockedBrokerPreflight = (
  authority: MutationExecutionAuthority,
  intent: Intent,
  closeOnly: boolean,
  preflightAt: string,
  dependencies: ExecutionProgramDependencies,
  protectionProofId?: string,
): Effect.Effect<BrokerPreflightResult, FinalSubmitAuthorizationFailure> =>
  Effect.gen(function* () {
    const requireCryptoEntryFeeBound =
      !closeOnly && intent.side === OrderSide.Buy && instrumentMarket(intent.symbol) === MarketKind.Crypto
    if (protectionProofId === undefined) {
      const cached = yield* dependencies.brokerStateCache.take(preflightAt, dependencies.riskPolicy.maxBrokerStateAgeMs)
      // Pre-check cached cut before broker HTTP so an already-stale cut fails without broker roundtrips.
      yield* dependencies.verifyBrokerStateVersion(cached.version, intent.intentId, requireCryptoEntryFeeBound)
      const snapshot = yield* confirmExecutionBrokerState(cached, intent, dependencies.brokerRead).pipe(
        withObservedStage('bayn.execution.broker-state-confirmation', { dependency: 'broker' }),
      )
      return { _tag: 'Cached', version: cached.version, snapshot } as const
    }
    if (
      !closeOnly ||
      authority.brokerIdentity.environment !== BrokerEnvironment.Sandbox ||
      dependencies.readProtectionSubmit === undefined
    )
      return yield* Effect.fail({ _tag: 'ProtectionReleaseUnavailable' as const })
    const asset = yield* (dependencies.brokerRead.projection?.fresh ?? dependencies.brokerRead)
      .assetBySymbol(intent.symbol, AssetReadPurpose.ExecutionAuthorization)
      .pipe(withObservedStage('bayn.execution.broker-state-confirmation', { dependency: 'broker' }))
    return { _tag: 'ProtectionClose', asset } as const
  })

const finalizeBrokerAuthorization = (
  authority: MutationExecutionAuthority,
  capital: FinalExecutionCapitalAuthorization,
  intent: Intent,
  closeOnly: boolean,
  preflight: BrokerPreflightResult,
  dependencies: ExecutionProgramDependencies,
  protectionProofId?: string,
  regularEquityCloseAt?: string,
): Effect.Effect<
  { readonly account: Account; readonly entryCryptoFeeBound: CryptoTakerFeeBps | null },
  FinalSubmitAuthorizationFailure
> =>
  Effect.gen(function* () {
    const shouldReadCommittedEntry =
      !closeOnly &&
      protectionProofId === undefined &&
      isV60Paper(authority) &&
      dependencies.riskPolicy.schemaVersion === 'bayn.execution-risk-policy.v8'
    const readRiskContext = dependencies.currentUtcInstant.pipe(
      Effect.flatMap((observedAt) =>
        dependencies.readFinalExecutionRiskContext(observedAt, shouldReadCommittedEntry ? intent.intentId : undefined),
      ),
    )
    let snapshot: ExecutionBrokerSubmitSnapshot
    let riskContext: FinalExecutionRiskContext
    let entryCryptoFeeBound: CryptoTakerFeeBps | null = null
    if (preflight._tag === 'Cached') {
      // Re-verify cached reconciliation version under WriterFence so any broker event, authority
      // restriction, or newer reconciliation that landed during unlocked preflight blocks transmit.
      entryCryptoFeeBound = yield* dependencies.verifyBrokerStateVersion(
        preflight.version,
        intent.intentId,
        !closeOnly && intent.side === OrderSide.Buy && instrumentMarket(intent.symbol) === MarketKind.Crypto,
      )
      snapshot = preflight.snapshot
      riskContext = yield* readRiskContext
    } else {
      const readProtectionSubmit = dependencies.readProtectionSubmit
      if (
        protectionProofId === undefined ||
        !closeOnly ||
        authority.brokerIdentity.environment !== BrokerEnvironment.Sandbox ||
        readProtectionSubmit === undefined
      )
        return yield* Effect.fail({ _tag: 'ProtectionReleaseUnavailable' as const })
      riskContext = yield* readRiskContext
      // Verify the protection release proof AFTER the unlocked fresh asset HTTP roundtrip completes
      // and INSIDE TX 2 WriterFence so any late partial_fill / pending_cancel notification committed
      // while assetBySymbol was in flight still blocks transmission with BrokerStateStale.
      const proof = yield* readProtectionSubmit(intent.intentId, protectionProofId)
      if (proof === undefined) return yield* Effect.fail({ _tag: 'BrokerStateStale' as const, protectionProofId })
      snapshot = {
        asset: preflight.asset.value,
        account: proof.account.value,
        positions: proof.positions.value,
        openOrders: proof.openOrders.value,
        accountObservedAt: proof.account.evidence.observedAt,
        positionsObservedAt: proof.positions.evidence.observedAt,
        ordersObservedAt: proof.openOrders.evidence.observedAt,
        positionsConfirmedAt: proof.positions.evidence.observedAt,
        ordersConfirmedAt: proof.openOrders.evidence.observedAt,
      }
    }
    const openingShort = shouldReadCommittedEntry && intent.protection?._tag === 'EquityShortBracket'
    const reference = riskContext.committedEntryReferencePriceMicros
    const observedAt = yield* dependencies.currentUtcInstant
    const refreshedAuthority =
      capital.persistedAuthority === undefined
        ? Result.succeed(authority)
        : validatePersistedCapitalGrantForSubmit(authority, capital.persistedAuthority, observedAt)
    if (Result.isFailure(refreshedAuthority)) return yield* Effect.fail(refreshedAuthority.failure)
    const validation = validateExecutionBrokerSubmitSnapshot(
      refreshedAuthority.success,
      capital.limits,
      intent,
      snapshot,
      observedAt,
      {
        closeOnly,
        maximumCryptoEntryTakerFeeBps: entryCryptoFeeBound,
        maxBrokerStateAgeMs: dependencies.riskPolicy.maxBrokerStateAgeMs,
        maxNetExposureMicros: dependencies.riskPolicy.maxNetExposureMicros,
        currentDailyTradedNotionalMicros: riskContext.dailyTradedNotionalMicros,
        maxDailyTradedNotionalMicros: dependencies.riskPolicy.maxDailyTradedNotionalMicros,
        dayStartEquityMicros: riskContext.dayStartEquityMicros,
        peakEquityMicros: riskContext.peakEquityMicros,
        maxDrawdownMicros: dependencies.riskPolicy.maxDrawdownMicros,
        ...(capital.hardCloseLimits === undefined ? {} : { hardCloseLimits: capital.hardCloseLimits }),
        ...(regularEquityCloseAt === undefined ? {} : { regularEquityCloseAt }),
        riskPolicySchemaVersion: dependencies.riskPolicy.schemaVersion,
        ...(riskContext.sessionDrawdown === undefined ? {} : { sessionDrawdown: riskContext.sessionDrawdown }),
        committedXenonTripleRisk: shouldReadCommittedEntry && riskContext.committedXenonTripleRisk === true,
        ...(openingShort && reference !== undefined ? { committedShortBidMicros: BigInt(reference) } : {}),
        ...(shouldReadCommittedEntry &&
        riskContext.committedF1HedgeHeldDirSymbols !== undefined &&
        riskContext.committedF1HedgeHeldDirSymbols.length > 0
          ? { committedF1HedgeHeldDirSymbols: riskContext.committedF1HedgeHeldDirSymbols }
          : {}),
      },
    )
    if (Result.isFailure(validation)) return yield* Effect.fail(validation.failure)
    return { account: snapshot.account, entryCryptoFeeBound }
  })

const readFinalSubmitRisk = (intentId: string, dependencies: ExecutionProgramDependencies) =>
  dependencies.intentStore
    .read(intentId)
    .pipe(Effect.flatMap((stored) => Effect.fromResult(selectStoredIntent(MutationOperation.Submit, intentId, stored))))

const validateFinalSubmitTime = (
  stored: StoredIntent,
  dependencies: ExecutionProgramDependencies,
  closeOnly: boolean,
): Effect.Effect<string, FinalSubmitAuthorizationFailure> =>
  Effect.gen(function* () {
    const observedAt = yield* dependencies.currentUtcInstant
    yield* Effect.fromResult(validateStartedSubmitRiskDecision(stored, Date.parse(observedAt)))
    const expiresAt = closeOnly ? dependencies.closeSubmitExpiresAt : dependencies.entrySubmitExpiresAt
    if (expiresAt === undefined || observedAt < expiresAt) return observedAt
    return yield* Effect.fail({ _tag: 'ExecutionWindowExpired' as const, expiresAt, observedAt })
  })

type TransmissionEvent = { readonly type: 'AUTHORIZED' } | { readonly type: 'FAILED' }

export const submitTransmissionMachine = setup({
  types: { events: {} as TransmissionEvent },
}).createMachine({
  id: 'submitTransmission',
  initial: 'Authorizing',
  states: {
    Authorizing: { on: { AUTHORIZED: 'Attempted', FAILED: 'Denied' } },
    Attempted: { type: 'final' },
    Denied: { type: 'final' },
  },
})

export const authorizeFinalBrokerSubmit = <A, E, R>(
  authority: MutationExecutionAuthority,
  intent: Intent,
  transmit: Effect.Effect<A, E, R>,
  dependencies: ExecutionProgramDependencies,
  protectionProofId?: string,
  resolvedCloseOnly?: boolean,
  regularEquityCloseAt?: string,
): Effect.Effect<A, E | FinalSubmitAuthorizationFailure, R> =>
  Effect.suspend(() => {
    let transmission = initialTransition(submitTransmissionMachine)[0]
    const advance = (event: TransmissionEvent) => {
      const previous = transmission
      transmission = getNextSnapshot(submitTransmissionMachine, previous, event)
      return transmission !== previous
    }
    return Effect.gen(function* () {
      const leaseDurationMs = yield* Effect.fromResult(
        resolveSubmitLeaseDurationMs({
          ...(dependencies.operationTimeoutMs === undefined
            ? {}
            : { operationTimeoutMs: dependencies.operationTimeoutMs }),
          ...(dependencies.submitLeaseDurationMs === undefined
            ? {}
            : { submitLeaseDurationMs: dependencies.submitLeaseDurationMs }),
        }),
      )
      // Pure policy check before any broker or database I/O.
      const policyLimits = executionPolicyLimits(authority, intent, dependencies)
      if (Result.isFailure(policyLimits)) return yield* Effect.fail(policyLimits.failure)
      const closeOnly =
        resolvedCloseOnly !== undefined
          ? resolvedCloseOnly
          : dependencies.isCloseOnlyIntent !== undefined
            ? yield* dependencies.isCloseOnlyIntent(intent.intentId, intent)
            : false
      // Intent terms and bound risk decision are immutable once IO_STARTED; read once and reject
      // an already-expired risk clock before spending unlocked broker preflight roundtrips.
      const startedIntent = yield* readFinalSubmitRisk(intent.intentId, dependencies)
      if (protectionProofId !== undefined && !canonicalJsonEqualV1(intent, startedIntent.intent))
        return yield* Effect.fail({ _tag: 'ProtectionCloseIntentChanged' as const })
      // A committed risk flag belongs to one executable order, not just its decision hash.
      // Only the transition from Approved to IoStarted may differ at this boundary.
      if (
        !closeOnly &&
        isV60Paper(authority) &&
        !canonicalJsonEqualV1(
          intent.state === IntentState.Approved ? { ...intent, state: IntentState.IoStarted } : intent,
          startedIntent.intent,
        )
      )
        return yield* Effect.fail({ _tag: 'InvalidRiskDecision' as const, operationLabel: 'V60 entry submit' })
      const preflightAt = yield* dependencies.currentUtcInstant
      yield* Effect.fromResult(validateStartedSubmitRiskDecision(startedIntent, Date.parse(preflightAt)))

      // Step 2 (Unlocked, NO WriterFence, NO PG TX): broker preflight outside PostgreSQL.
      const preflight = yield* runUnlockedBrokerPreflight(
        authority,
        intent,
        closeOnly,
        preflightAt,
        dependencies,
        protectionProofId,
      )

      // TX 2 (< 5 ms, WriterFence): re-verify authority, grant lock, risk context, post-preflight
      // protection release proof, freshness/limits, and acquire durable in-flight submit lease.
      const leaseExpiresAt = yield* retryWriterAcquisition(
        dependencies.writerFence,
        Effect.gen(function* () {
          yield* dependencies.mutationStore.authorizeSubmit(intent.intentId, closeOnly)
          const capital = yield* finalExecutionGrantAuthorization(authority, intent, dependencies)
          yield* validateFinalSubmitTime(startedIntent, dependencies, closeOnly)
          const broker = yield* finalizeBrokerAuthorization(
            authority,
            capital,
            intent,
            closeOnly,
            preflight,
            dependencies,
            protectionProofId,
            regularEquityCloseAt,
          )
          const transmitAt = yield* validateFinalSubmitTime(startedIntent, dependencies, closeOnly)
          yield* Effect.fromResult(
            validateCryptoEntryFeeCeiling(intent, broker.account, broker.entryCryptoFeeBound, closeOnly, transmitAt),
          )
          const nextLeaseExpiresAt = yield* Effect.fromResult(submitLeaseExpiresAt(transmitAt, leaseDurationMs))
          if (dependencies.mutationStore.acquireSubmitLease !== undefined) {
            yield* dependencies.mutationStore.acquireSubmitLease(intent.intentId, intent.accountId, nextLeaseExpiresAt)
          }
          return nextLeaseExpiresAt
        }),
        {
          stage: 'bayn.execution.submit-authorization-contention-backoff',
          acquisitionDelaysMs: [25, 50, 100, 200, 400],
          mapFenceError: (error) => error,
        },
      )

      // Step 4 (Unlocked, NO WriterFence, NO PG TX): pre-wire deadline + lease guard (Execution.lean:183-189)
      // immediately before dispatching idempotent POST /v2/orders. Require strictly enough remaining lease
      // to cover the upcoming broker HTTP timeout so recovery cannot mark the submit unknown mid-flight.
      const preWireAt = yield* validateFinalSubmitTime(startedIntent, dependencies, closeOnly)
      const preWireMillis = parseUtcMillis(preWireAt)
      const leaseExpiresMillis = parseUtcMillis(leaseExpiresAt)
      const requiredRemainingLeaseMs =
        dependencies.operationTimeoutMs ??
        (dependencies.submitLeaseDurationMs === undefined ? defaultOperationTimeoutMs : 0)
      if (
        preWireMillis === undefined ||
        leaseExpiresMillis === undefined ||
        leaseExpiresMillis - preWireMillis <= requiredRemainingLeaseMs
      ) {
        return yield* Effect.fail({
          _tag: 'ExecutionWindowExpired' as const,
          expiresAt: leaseExpiresAt,
          observedAt: preWireAt,
        })
      }
      if (!advance({ type: 'AUTHORIZED' }) || !transmission.matches('Attempted'))
        return yield* Effect.die('broker submit already settled in this run')
      return yield* transmit
    }).pipe(
      Effect.tapError((cause) => {
        advance({ type: 'FAILED' })
        return protectionProofId === undefined || !transmission.matches('Denied')
          ? Effect.void
          : Effect.logInfo('Scoped protection close stopped before transmission').pipe(
              Effect.annotateLogs({
                intentId: intent.intentId,
                reason: typeof cause === 'object' && cause !== null && '_tag' in cause ? String(cause._tag) : 'unknown',
              }),
            )
      }),
      Effect.catchCause((failure) =>
        Effect.failCause(
          Cause.map(failure, (cause) =>
            transmission.matches('Attempted') && cause instanceof WriterFenceError
              ? unknownOutcome({
                  operation: MutationOperation.Submit,
                  message: 'final submit transaction failed after broker transmission began',
                  cause,
                })
              : cause,
          ),
        ),
      ),
    )
  })

const provideCoordinatorDependencies = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  dependencies: ExecutionProgramDependencies,
) =>
  effect.pipe(
    Effect.provideService(BrokerRead, dependencies.brokerRead),
    Effect.provideService(BrokerMutation, dependencies.brokerMutation),
    Effect.provideService(IntentStore, dependencies.intentStore),
    Effect.provideService(MutationStore, dependencies.mutationStore),
    Effect.provideService(WriterFence, dependencies.writerFence),
  )

const earlierDefinedInstant = (left: string | undefined, right: string | undefined): string | undefined => {
  if (left === undefined) return right
  if (right === undefined) return left
  return left < right ? left : right
}

const scopeSubmitDeadline = (
  dependencies: ExecutionProgramDependencies,
  submitExpiresAt: string | undefined,
): ExecutionProgramDependencies => {
  if (submitExpiresAt === undefined) return dependencies
  const entrySubmitExpiresAt = earlierDefinedInstant(dependencies.entrySubmitExpiresAt, submitExpiresAt)
  const closeSubmitExpiresAt = earlierDefinedInstant(dependencies.closeSubmitExpiresAt, submitExpiresAt)
  return {
    ...dependencies,
    ...(entrySubmitExpiresAt === undefined ? {} : { entrySubmitExpiresAt }),
    ...(closeSubmitExpiresAt === undefined ? {} : { closeSubmitExpiresAt }),
  }
}

export type ExecutionProgramConstructionFailure =
  | {
      readonly _tag: 'ExecutionProgramRequiresMutationAuthority'
      readonly brokerAccess: Exclude<BrokerAccess, BrokerAccess.Mutation>
    }
  | {
      readonly _tag: 'InvalidSubmitLeaseConfiguration'
      readonly operationTimeoutMs?: number
      readonly submitLeaseDurationMs?: number
    }

export const makeExecutionProgram = (authority: ExecutionAuthority, dependencies: ExecutionProgramDependencies) => {
  if (authority.brokerAccess !== BrokerAccess.Mutation) {
    return Result.fail<ExecutionProgramConstructionFailure>({
      _tag: 'ExecutionProgramRequiresMutationAuthority',
      brokerAccess: authority.brokerAccess,
    })
  }
  const resolvedSubmitLease = resolveSubmitLeaseDurationMs({
    ...(dependencies.operationTimeoutMs === undefined ? {} : { operationTimeoutMs: dependencies.operationTimeoutMs }),
    ...(dependencies.submitLeaseDurationMs === undefined
      ? {}
      : { submitLeaseDurationMs: dependencies.submitLeaseDurationMs }),
  })
  if (Result.isFailure(resolvedSubmitLease)) {
    return Result.fail<ExecutionProgramConstructionFailure>({
      _tag: 'InvalidSubmitLeaseConfiguration',
      ...(dependencies.operationTimeoutMs === undefined ? {} : { operationTimeoutMs: dependencies.operationTimeoutMs }),
      ...(dependencies.submitLeaseDurationMs === undefined
        ? {}
        : { submitLeaseDurationMs: dependencies.submitLeaseDurationMs }),
    })
  }
  const submitLeaseDurationMs = resolvedSubmitLease.success
  const resolvedDependencies: ExecutionProgramDependencies = {
    ...dependencies,
    submitLeaseDurationMs,
  }
  const mutationAuthority: MutationExecutionAuthority = authority
  const coordinatorDependencies = (
    submitExpiresAt?: string,
    protectionProofId?: string,
    resolvedCloseOnly?: boolean,
    regularEquityCloseAt?: string,
  ): ExecutionProgramDependencies => {
    const scoped = scopeSubmitDeadline(resolvedDependencies, submitExpiresAt)
    return {
      ...scoped,
      brokerMutation: makeAuthorityGuardedBrokerMutation(authority, {
        brokerMutation: scoped.brokerMutation,
        finalSubmitAuthorization: (intent, transmit) =>
          authorizeFinalBrokerSubmit(
            mutationAuthority,
            intent,
            transmit,
            scoped,
            protectionProofId,
            resolvedCloseOnly,
            regularEquityCloseAt,
          ),
      }),
    }
  }
  const defaultCoordinatorDependencies = coordinatorDependencies()
  const isCloseOnlyIntent = (intentId: string) =>
    dependencies.isCloseOnlyIntent === undefined ? Effect.succeed(false) : dependencies.isCloseOnlyIntent(intentId)
  return Result.succeed({
    _tag: 'ExecutionProgram' as const,
    schemaVersion: 'bayn.execution-program.v1' as const,
    authority,
    recordReconciliation: dependencies.brokerStateCache.record,
    invalidateBrokerState: dependencies.brokerStateCache.invalidate,
    dryRunSubmit: (intentId: string) =>
      provideCoordinatorDependencies(dryRunSubmit(intentId), defaultCoordinatorDependencies),
    submit: (intentId: string, consistencyDelayMs: number, submitExpiresAt: string, regularEquityCloseAt?: string) =>
      isCloseOnlyIntent(intentId).pipe(
        Effect.flatMap((closeOnly) =>
          provideCoordinatorDependencies(
            submit(intentId, consistencyDelayMs, closeOnly, submitLeaseDurationMs),
            coordinatorDependencies(submitExpiresAt, undefined, closeOnly, regularEquityCloseAt),
          ),
        ),
      ),
    submitProtectionClose: (prepared: PreparedProtectionClose, consistencyDelayMs: number) =>
      provideCoordinatorDependencies(
        submitProtectionClose(prepared, consistencyDelayMs, submitLeaseDurationMs),
        coordinatorDependencies(prepared.submitExpiresAt, prepared.proofId),
      ),
    ratchetProtectionStopOrder: (input: ExecuteProtectionGroupRatchetInput) => {
      const guardedReplaceStopOrder = (replaceInput: ReplaceStopOrderInput) => {
        const replacer = defaultCoordinatorDependencies.brokerMutation.replaceStopOrder
        if (replacer === undefined) {
          return Effect.fail(
            new ReplaceOrderError({
              kind: ReplaceOrderErrorKind.FatalContract,
              recoveryAction: StopReplaceHttpRecoveryAction.FatalContract,
              message: 'broker mutation capability does not expose atomic replaceStopOrder',
              retryable: false,
              sentToBroker: false,
              brokerOrderId: replaceInput.request.brokerOrderId,
            }),
          )
        }
        return dependencies.brokerStateCache.invalidate.pipe(
          Effect.andThen(replacer(input.be30 === undefined ? replaceInput : { ...replaceInput, be30: input.be30 })),
          Effect.ensuring(dependencies.brokerStateCache.invalidate),
        )
      }
      const command = input.be30
      const protocol = { schemaVersion: authority.strategy.parameterSchemaVersion }
      if (isJevProtocolV55OrNewer(protocol))
        return Effect.fail(
          new ReplaceOrderError({
            kind: ReplaceOrderErrorKind.FatalContract,
            recoveryAction: StopReplaceHttpRecoveryAction.FatalContract,
            message: `${protocol.schemaVersion} disables BE20/BE30 breakeven stop replacement`,
            retryable: false,
            sentToBroker: false,
            brokerOrderId: input.parent.brokerOrderId,
          }),
        )
      const requiresBe30 = hasBreakevenRatchetProtocol(protocol)
      if (command === undefined && !requiresBe30)
        return executeProtectionGroupBreakevenRatchet(input, guardedReplaceStopOrder)
      const expectedBeConfig = be30ConfigForProtocol(protocol)
      const collar = expectedBeConfig.limitSlippageBps
      const expectedTriggerBps = expectedBeConfig.policy.breakevenRatchet.activateFavorableBps
      const transmit = dependencies.intentStore.transmitBe30
      if (
        !requiresBe30 ||
        command === undefined ||
        input.config?.limitSlippageBps !== collar ||
        input.config.policy.breakevenRatchet.mode !== 'entry_breakeven' ||
        input.config.policy.breakevenRatchet.activateFavorableBps !== expectedTriggerBps ||
        (command.limitSlippageBps ?? be30Config.limitSlippageBps) !== collar ||
        (command.triggerBps ?? be30Config.policy.breakevenRatchet.activateFavorableBps) !== expectedTriggerBps ||
        authority.strategy.name !== 'jev' ||
        command.authorityGenerationHash !== authority.capitalAuthority.authorityGenerationHash ||
        command.accountId !== authority.brokerIdentity.accountId ||
        command.accountId !== input.parent.accountId ||
        transmit === undefined ||
        defaultCoordinatorDependencies.brokerMutation.replaceStopOrder === undefined
      ) {
        return Effect.fail(
          new ReplaceOrderError({
            kind: ReplaceOrderErrorKind.FatalContract,
            recoveryAction: StopReplaceHttpRecoveryAction.FatalContract,
            message:
              'BE30 requires matching composite mutation authority, a fenced reservation and atomic stop replacement',
            retryable: false,
            sentToBroker: false,
            brokerOrderId: input.parent.brokerOrderId,
          }),
        )
      }
      return transmit(
        command,
        Effect.gen(function* () {
          const now = yield* dependencies.currentUtcInstant
          if (now < input.observedAt || now >= command.validUntil)
            return abortRatchet('STALE_OR_INVALID_QUOTE', 'BE30 transmission lease expired')
          return yield* executeProtectionGroupBreakevenRatchet(
            {
              ...input,
              observedAt: now,
              timeoutMs: Math.min(input.timeoutMs ?? 5000, Date.parse(command.validUntil) - Date.parse(now)),
            },
            guardedReplaceStopOrder,
          )
        }),
      ).pipe(
        Effect.map(
          (outcome) =>
            outcome ?? abortRatchet('UNVERIFIED_PROTECTION_GROUP', 'BE30 reservation is spent or no longer current'),
        ),
      )
    },
    cancelProtectionOrder: (
      intentId: string,
      brokerOrderId: string,
      exitTarget: JevExitTarget | undefined,
      reanchor?: boolean,
    ) =>
      Effect.gen(function* () {
        const observedAt = yield* dependencies.currentUtcInstant
        let admission = yield* dependencies.intentStore.beginProtectionCancel(
          intentId,
          brokerOrderId,
          observedAt,
          exitTarget,
          reanchor,
        )
        if (admission._tag === 'PendingUnknown' && admission.verifyWorkingOrder !== undefined) {
          // No SQL lease spans this network read. A child lookup may omit its verified parent.
          const { parentBrokerOrderId } = admission.verifyWorkingOrder
          const fresh = dependencies.brokerRead.projection?.fresh ?? dependencies.brokerRead
          const read = yield* fresh.orderById(brokerOrderId).pipe(Effect.result)
          if (Result.isFailure(read)) {
            return { _tag: 'PendingUnknown', command: admission.command } as const
          }
          const { value, evidence } = read.success
          const retryObservedAt = yield* dependencies.currentUtcInstant
          admission = yield* dependencies.intentStore.beginProtectionCancel(
            intentId,
            brokerOrderId,
            retryObservedAt,
            exitTarget,
            reanchor,
            {
              requestedAt: admission.command.requestedAt,
              startedAt: observedAt,
              read: {
                evidence,
                value:
                  parentBrokerOrderId !== null && value.parentBrokerOrderId === undefined
                    ? { ...value, parentBrokerOrderId }
                    : value,
              },
            },
          )
        }
        switch (admission._tag) {
          case 'NotEligible':
            return { _tag: 'NotEligible' } as const
          case 'PendingUnknown':
            return admission
          case 'Accepted':
            return { _tag: 'Accepted', phase: 'Durable', receipt: admission.receipt } as const
          case 'New': {
            const receipt = yield* dependencies.brokerStateCache.invalidate.pipe(
              Effect.andThen(defaultCoordinatorDependencies.brokerMutation.cancel(brokerOrderId)),
              Effect.ensuring(dependencies.brokerStateCache.invalidate),
            )
            const accepted = yield* dependencies.intentStore.recordProtectionCancelAccepted(admission.command, receipt)
            if (accepted._tag === 'Accepted') {
              return { _tag: 'Accepted', phase: 'Fresh', receipt: accepted.receipt } as const
            }
            return accepted
          }
        }
      }),
    cancel: (
      intentId: string,
      consistencyDelayMs: number,
      expiredEntryCancellation?: ExpiredEntryCancellationAdmission,
    ) =>
      dependencies.brokerStateCache.invalidate.pipe(
        Effect.andThen(
          provideCoordinatorDependencies(
            cancel(intentId, consistencyDelayMs, expiredEntryCancellation),
            defaultCoordinatorDependencies,
          ),
        ),
      ),
    recover: (
      intentId: string,
      operation: MutationOperation,
      options?: { readonly preserveBrokerStateCache?: boolean },
    ) => {
      const runRecover = provideCoordinatorDependencies(
        recover(
          intentId,
          operation,
          dependencies.allowPositiveLeaseRecovery === true ? { allowPositiveLeaseRecovery: true } : undefined,
        ),
        defaultCoordinatorDependencies,
      )
      if (options?.preserveBrokerStateCache !== true) {
        return dependencies.brokerStateCache.invalidate.pipe(Effect.andThen(runRecover))
      }
      return runRecover.pipe(
        Effect.tap((event) => {
          const readOnlyRecoveryFound =
            event.operation === MutationOperation.Submit &&
            event.eventType === MutationEventType.RecoveryFound &&
            event.brokerOrderId !== undefined
          if (!readOnlyRecoveryFound) return dependencies.brokerStateCache.invalidate
          const healthSnapshot = dependencies.brokerRead.projection?.healthSnapshot
          if (healthSnapshot === undefined) return Effect.void
          return healthSnapshot.pipe(
            Effect.result,
            Effect.flatMap((health) =>
              Result.isSuccess(health) ? Effect.void : dependencies.brokerStateCache.invalidate,
            ),
          )
        }),
        Effect.onExit((exit) => (Exit.isFailure(exit) ? dependencies.brokerStateCache.invalidate : Effect.void)),
      )
    },
  })
}

type ConstructedExecutionProgram = Result.Result.Success<ReturnType<typeof makeExecutionProgram>>

export type ExecutionProgram = Omit<ConstructedExecutionProgram, 'ratchetProtectionStopOrder'> & {
  readonly ratchetProtectionStopOrder?: ConstructedExecutionProgram['ratchetProtectionStopOrder']
}
