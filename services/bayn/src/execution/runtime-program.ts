import { hasBreakevenRatchetProtocol, isJevProtocolV55OrNewer } from '../jev/protocol-features'
import { be30Config, be30ConfigForProtocol } from './be30'
import { Cause, Effect, Result } from 'effect'
import { getNextSnapshot, initialTransition, setup } from 'xstate'
import type { CryptoTakerFeeBps } from '../broker/crypto-fees'
import { instrumentMarket, MarketKind } from '../instruments'
import { OrderSide } from './contracts'
import type { JevExitTarget } from '../jev/exit'
import { BrokerEnvironment } from '../broker/identity'
import type { VerifiedProtectionReleaseSchema } from './protection-release'

import { AssetReadPurpose, BrokerRead, type Account, type BrokerReadShape } from '../broker/alpaca/model'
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
import { selectStoredIntent, validateStartedSubmitRiskDecision } from './coordinator-decisions'
import type { Intent } from './contracts'
import {
  BrokerAccess,
  type ExecutionCapitalLimits,
  type ExecutionAuthority,
  type GrantedCapitalAuthority,
  type MutationExecutionAuthority,
} from './authority'
import { IntentStore, type IntentStoreService, type StoredIntent } from './intents/domain'
import { MutationStore, type ExpiredEntryCancellationAdmission, type MutationStoreShape } from './mutations/model'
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
import { WriterFence, WriterFenceError, type WriterFenceService } from './writer-fence'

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
  ) => Effect.Effect<
    { readonly dailyTradedNotionalMicros: string; readonly peakEquityMicros: string },
    FinalSubmitAuthorizationFailure
  >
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
}

interface FinalExecutionCapitalAuthorization {
  readonly limits: ExecutionCapitalLimits
  readonly hardCloseLimits?: Pick<ExecutionCapitalLimits, 'maxOrderNotionalMicros' | 'maxDailyLossMicros'>
  readonly persistedAuthority?: GrantedCapitalAuthority
}

const executionPolicyLimits = (
  authority: MutationExecutionAuthority,
  intent: Intent,
  dependencies: ExecutionProgramDependencies,
): Result.Result<ExecutionCapitalLimits, FinalSubmitAuthorizationFailure> => {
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

const finalBrokerAuthorization = (
  authority: MutationExecutionAuthority,
  capital: FinalExecutionCapitalAuthorization,
  intent: Intent,
  closeOnly: boolean,
  dependencies: ExecutionProgramDependencies,
  protectionProofId?: string,
): Effect.Effect<
  { readonly account: Account; readonly entryCryptoFeeBound: CryptoTakerFeeBps | null },
  FinalSubmitAuthorizationFailure
> => {
  return Effect.gen(function* () {
    const readRiskContext = dependencies.currentUtcInstant.pipe(
      Effect.flatMap(dependencies.readFinalExecutionRiskContext),
    )
    const protectedRiskContext = protectionProofId === undefined ? undefined : yield* readRiskContext
    let snapshot: ExecutionBrokerSubmitSnapshot
    let entryCryptoFeeBound: CryptoTakerFeeBps | null = null
    if (protectionProofId === undefined) {
      const cached = yield* dependencies.brokerStateCache.take(
        yield* dependencies.currentUtcInstant,
        dependencies.riskPolicy.maxBrokerStateAgeMs,
      )
      entryCryptoFeeBound = yield* dependencies.verifyBrokerStateVersion(
        cached.version,
        intent.intentId,
        !closeOnly && intent.side === OrderSide.Buy && instrumentMarket(intent.symbol) === MarketKind.Crypto,
      )
      snapshot = yield* confirmExecutionBrokerState(cached, intent, dependencies.brokerRead).pipe(
        withObservedStage('bayn.execution.broker-state-confirmation', { dependency: 'broker' }),
      )
    } else {
      if (
        !closeOnly ||
        authority.brokerIdentity.environment !== BrokerEnvironment.Sandbox ||
        dependencies.readProtectionSubmit === undefined
      )
        return yield* Effect.fail({ _tag: 'ProtectionReleaseUnavailable' as const })
      const asset = yield* dependencies.brokerRead.assetBySymbol(intent.symbol, AssetReadPurpose.ExecutionAuthorization)
      const proof = yield* dependencies.readProtectionSubmit(intent.intentId, protectionProofId)
      if (proof === undefined) return yield* Effect.fail({ _tag: 'BrokerStateStale' as const, protectionProofId })
      snapshot = {
        asset: asset.value,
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
    const riskContext = protectedRiskContext ?? (yield* readRiskContext)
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
        peakEquityMicros: riskContext.peakEquityMicros,
        maxDrawdownMicros: dependencies.riskPolicy.maxDrawdownMicros,
        ...(capital.hardCloseLimits === undefined ? {} : { hardCloseLimits: capital.hardCloseLimits }),
      },
    )
    if (Result.isFailure(validation)) return yield* Effect.fail(validation.failure)
    return { account: snapshot.account, entryCryptoFeeBound }
  })
}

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

type ProtectionCancelEvent =
  | { readonly type: 'NOT_ELIGIBLE' }
  | { readonly type: 'ACCEPTED_DURABLE' }
  | { readonly type: 'NEW_COMMAND' }
  | { readonly type: 'VERIFY_WORKING_ORDER' }
  | { readonly type: 'PENDING_UNKNOWN' }
  | { readonly type: 'READBACK_SUCCEEDED' }
  | { readonly type: 'READBACK_FAILED' }
  | { readonly type: 'CANCEL_RETURNED' }
  | { readonly type: 'CANCEL_FAILED' }
  | { readonly type: 'RECEIPT_ACCEPTED' }
  | { readonly type: 'RECEIPT_PENDING_UNKNOWN' }
  | { readonly type: 'RECEIPT_FAILED' }

export const protectionCancelMachine = setup({
  types: { events: {} as ProtectionCancelEvent },
}).createMachine({
  id: 'protectionCancel',
  initial: 'Admitting',
  states: {
    Admitting: {
      on: {
        NOT_ELIGIBLE: 'NotEligible',
        ACCEPTED_DURABLE: 'AcceptedDurable',
        NEW_COMMAND: 'CancelingBroker',
        VERIFY_WORKING_ORDER: 'VerifyingWorkingOrder',
        PENDING_UNKNOWN: 'PendingUnknown',
      },
    },
    VerifyingWorkingOrder: {
      on: {
        READBACK_SUCCEEDED: 'Readmitting',
        READBACK_FAILED: 'PendingUnknown',
      },
    },
    Readmitting: {
      on: {
        NOT_ELIGIBLE: 'NotEligible',
        ACCEPTED_DURABLE: 'AcceptedDurable',
        NEW_COMMAND: 'CancelingBroker',
        PENDING_UNKNOWN: 'PendingUnknown',
      },
    },
    CancelingBroker: {
      on: {
        CANCEL_RETURNED: 'RecordingReceipt',
        CANCEL_FAILED: 'Failed',
      },
    },
    RecordingReceipt: {
      on: {
        RECEIPT_ACCEPTED: 'AcceptedFresh',
        RECEIPT_PENDING_UNKNOWN: 'PendingUnknown',
        RECEIPT_FAILED: 'Failed',
      },
    },
    NotEligible: { type: 'final' },
    AcceptedDurable: { type: 'final' },
    AcceptedFresh: { type: 'final' },
    PendingUnknown: { type: 'final' },
    Failed: { type: 'final' },
  },
})

export const authorizeFinalBrokerSubmit = <A, E, R>(
  authority: MutationExecutionAuthority,
  intent: Intent,
  transmit: Effect.Effect<A, E, R>,
  dependencies: ExecutionProgramDependencies,
  protectionProofId?: string,
  resolvedCloseOnly?: boolean,
): Effect.Effect<A, E | FinalSubmitAuthorizationFailure, R> =>
  Effect.suspend(() => {
    let transmission = initialTransition(submitTransmissionMachine)[0]
    const advance = (event: TransmissionEvent) => {
      const previous = transmission
      transmission = getNextSnapshot(submitTransmissionMachine, previous, event)
      return transmission !== previous
    }
    return dependencies.writerFence
      .transaction(
        Effect.gen(function* () {
          const closeOnly =
            resolvedCloseOnly !== undefined
              ? resolvedCloseOnly
              : dependencies.isCloseOnlyIntent !== undefined
                ? yield* dependencies.isCloseOnlyIntent(intent.intentId, intent)
                : false
          yield* dependencies.mutationStore.authorizeSubmit(intent.intentId, closeOnly)
          // The writer-fence transaction owns Bayn's PostgreSQL writer for this interval, so the started intent bytes are
          // stable until commit. Reuse them and re-evaluate only the time-bound risk decision after broker I/O.
          const startedIntent = yield* readFinalSubmitRisk(intent.intentId, dependencies)
          if (protectionProofId !== undefined && !canonicalJsonEqualV1(intent, startedIntent.intent))
            return yield* Effect.fail({ _tag: 'ProtectionCloseIntentChanged' as const })
          yield* validateFinalSubmitTime(startedIntent, dependencies, closeOnly)
          const capital = yield* finalExecutionGrantAuthorization(authority, intent, dependencies)
          yield* validateFinalSubmitTime(startedIntent, dependencies, closeOnly)
          const broker = yield* finalBrokerAuthorization(
            authority,
            capital,
            intent,
            closeOnly,
            dependencies,
            protectionProofId,
          )
          const transmitAt = yield* validateFinalSubmitTime(startedIntent, dependencies, closeOnly)
          yield* Effect.fromResult(
            validateCryptoEntryFeeCeiling(intent, broker.account, broker.entryCryptoFeeBound, closeOnly, transmitAt),
          )
          if (!advance({ type: 'AUTHORIZED' }) || !transmission.matches('Attempted'))
            return yield* Effect.die('broker submit already settled in this run')
          return yield* transmit
        }),
      )
      .pipe(
        Effect.tapError((cause) => {
          advance({ type: 'FAILED' })
          return protectionProofId === undefined || !transmission.matches('Denied')
            ? Effect.void
            : Effect.logInfo('Scoped protection close stopped before transmission').pipe(
                Effect.annotateLogs({
                  intentId: intent.intentId,
                  reason:
                    typeof cause === 'object' && cause !== null && '_tag' in cause ? String(cause._tag) : 'unknown',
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

export const makeExecutionProgram = (authority: ExecutionAuthority, dependencies: ExecutionProgramDependencies) => {
  if (authority.brokerAccess !== BrokerAccess.Mutation) {
    return Result.fail({
      _tag: 'ExecutionProgramRequiresMutationAuthority' as const,
      brokerAccess: authority.brokerAccess,
    })
  }
  const mutationAuthority: MutationExecutionAuthority = authority
  const coordinatorDependencies = (
    submitExpiresAt?: string,
    protectionProofId?: string,
    resolvedCloseOnly?: boolean,
  ): ExecutionProgramDependencies => {
    const scoped = scopeSubmitDeadline(dependencies, submitExpiresAt)
    return {
      ...scoped,
      brokerMutation: makeAuthorityGuardedBrokerMutation(authority, {
        brokerMutation: scoped.brokerMutation,
        finalSubmitAuthorization: (intent, transmit) =>
          authorizeFinalBrokerSubmit(mutationAuthority, intent, transmit, scoped, protectionProofId, resolvedCloseOnly),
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
    submit: (intentId: string, consistencyDelayMs: number, submitExpiresAt: string) =>
      isCloseOnlyIntent(intentId).pipe(
        Effect.flatMap((closeOnly) =>
          provideCoordinatorDependencies(
            submit(intentId, consistencyDelayMs, closeOnly),
            coordinatorDependencies(submitExpiresAt, undefined, closeOnly),
          ),
        ),
      ),
    submitProtectionClose: (prepared: PreparedProtectionClose, consistencyDelayMs: number) =>
      provideCoordinatorDependencies(
        submitProtectionClose(prepared, consistencyDelayMs),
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
        let state = initialTransition(protectionCancelMachine)[0]
        const transition = (event: ProtectionCancelEvent) => {
          state = getNextSnapshot(protectionCancelMachine, state, event)
        }
        const observedAt = yield* dependencies.currentUtcInstant
        let admission = yield* dependencies.intentStore.beginProtectionCancel(
          intentId,
          brokerOrderId,
          observedAt,
          exitTarget,
          reanchor,
        )
        if (admission._tag === 'PendingUnknown' && admission.verifyWorkingOrder !== undefined) {
          transition({ type: 'VERIFY_WORKING_ORDER' })
          // No SQL lease spans this network read. A child lookup may omit its verified parent.
          const { parentBrokerOrderId } = admission.verifyWorkingOrder
          const fresh = dependencies.brokerRead.projection?.fresh ?? dependencies.brokerRead
          const read = yield* fresh.orderById(brokerOrderId).pipe(Effect.result)
          if (Result.isFailure(read)) {
            transition({ type: 'READBACK_FAILED' })
            return { _tag: 'PendingUnknown', command: admission.command } as const
          }
          transition({ type: 'READBACK_SUCCEEDED' })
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
            transition({ type: 'NOT_ELIGIBLE' })
            return { _tag: 'NotEligible' } as const
          case 'PendingUnknown':
            transition({ type: 'PENDING_UNKNOWN' })
            return admission
          case 'Accepted':
            transition({ type: 'ACCEPTED_DURABLE' })
            return { _tag: 'Accepted', phase: 'Durable', receipt: admission.receipt } as const
          case 'New': {
            transition({ type: 'NEW_COMMAND' })
            const receipt = yield* dependencies.brokerStateCache.invalidate.pipe(
              Effect.andThen(defaultCoordinatorDependencies.brokerMutation.cancel(brokerOrderId)),
              Effect.ensuring(dependencies.brokerStateCache.invalidate),
              Effect.tapError(() => Effect.sync(() => transition({ type: 'CANCEL_FAILED' }))),
            )
            transition({ type: 'CANCEL_RETURNED' })
            const accepted = yield* dependencies.intentStore
              .recordProtectionCancelAccepted(admission.command, receipt)
              .pipe(Effect.tapError(() => Effect.sync(() => transition({ type: 'RECEIPT_FAILED' }))))
            if (accepted._tag === 'Accepted') {
              transition({ type: 'RECEIPT_ACCEPTED' })
              return { _tag: 'Accepted', phase: 'Fresh', receipt: accepted.receipt } as const
            }
            transition({ type: 'RECEIPT_PENDING_UNKNOWN' })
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
    recover: (intentId: string, operation: MutationOperation) =>
      dependencies.brokerStateCache.invalidate.pipe(
        Effect.andThen(provideCoordinatorDependencies(recover(intentId, operation), defaultCoordinatorDependencies)),
      ),
  })
}

type ConstructedExecutionProgram = Result.Result.Success<ReturnType<typeof makeExecutionProgram>>

export type ExecutionProgram = Omit<ConstructedExecutionProgram, 'ratchetProtectionStopOrder'> & {
  readonly ratchetProtectionStopOrder?: ConstructedExecutionProgram['ratchetProtectionStopOrder']
}
