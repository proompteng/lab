import { Effect, Ref, Result } from 'effect'
import { getNextSnapshot, initialTransition } from 'xstate'
import type { ApplicationPlan } from '../app'
import { runtimeAuthorityDriverMachine } from './generation-cycle'
import { executionObserveSuccessorGenerationHash } from '../blocked-generation-recovery'
import { BrokerEnvironment } from '../broker/identity'
import {
  type AuthorityGenerationStoreShape,
  type CapitalGrantLifecycleStoreShape,
} from '../db/execution-store/contract'
import { BrokerAccess, noCapitalAuthority, reconciliationIncompleteRestrictionReason } from '../execution/authority'
import {
  Authority,
  KillState,
  OrderStatus,
  ReconciliationStatus,
  type AuthorityState,
  type ResearchCapitalGrantGeneration,
} from '../execution/contracts'
import {
  decodeCapitalActivationConfigurationResult,
  decodeResearchCapitalBuildLineageResult,
  isResearchCapitalActivationRequest,
  isResearchCapitalBuildContinuation,
  researchCapitalGrantProof,
  researchCapitalBuildLineageIsCurrent,
  researchCapitalBuildContinuationIsBound,
  researchCapitalGenerationIsBoundToBuildLineage,
  researchCapitalGenerationIsBoundToRequest,
  type ExecutionPolicy,
  type ResearchCapitalActivationRequest,
  type ResearchCapitalBuildContinuation,
  type ResearchCapitalBuildLineage,
} from '../execution/configuration'
import { CapitalActivationReconciliationNotExact, OperationalError } from '../errors'
import {
  decideExecutionMandateAuthority,
  executionAuthorityDisposition,
  isExecutionCyclePreflightStoreRestriction,
} from '../execution/mandate'
import { legacyAuthorityGenerationV3SchemaVersion } from '../execution/legacy-wire'
import { canonicalHashV1Result } from '../hash'
import { strategyTradingProtocol } from '../strategy'
import { makeBuildContractRiskPolicy, strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { type ReconciliationPassError, type ReconciliationPassResult } from '../reconciler'
import type { ReconciledBrokerState } from '../simulation-reconciliation/broker-model'
import { projectCapitalReadback, type RuntimeState } from '../runtime-state'

export type ReadOnlyExecutionPolicy = Extract<ExecutionPolicy, { readonly brokerAccess: BrokerAccess.ReadOnly }>

export const capitalActivationOperationalError = (message: string, cause?: unknown): OperationalError =>
  new OperationalError({
    component: 'strategy',
    operation: 'capital-activation',
    message,
    retryable: false,
    cause: cause === undefined ? { _tag: 'CapitalActivationPreparationRejected' } : cause,
  })

export interface ConfiguredCapitalActivation {
  readonly request: ResearchCapitalActivationRequest
  readonly buildContinuation: ResearchCapitalBuildContinuation | null
  readonly buildLineage: ResearchCapitalBuildLineage | null
}

export const decodeConfiguredCapitalActivation = (
  serialized: string,
  serializedBuildLineage?: string,
): Result.Result<ConfiguredCapitalActivation, string> => {
  let value: unknown
  try {
    value = JSON.parse(serialized) as unknown
  } catch {
    return Result.fail('configured capital activation is not valid JSON')
  }
  const decoded = decodeCapitalActivationConfigurationResult(value)
  if (Result.isFailure(decoded)) {
    return Result.fail('configured capital activation failed its canonical schema and hash validation')
  }
  let buildLineage: ResearchCapitalBuildLineage | null = null
  if (serializedBuildLineage !== undefined) {
    let lineageValue: unknown
    try {
      lineageValue = JSON.parse(serializedBuildLineage) as unknown
    } catch {
      return Result.fail('configured research capital build lineage is not valid JSON')
    }
    const decodedLineage = decodeResearchCapitalBuildLineageResult(lineageValue)
    if (Result.isFailure(decodedLineage)) {
      return Result.fail('configured research capital build lineage failed its strict schema validation')
    }
    buildLineage = decodedLineage.success
  }
  if (isResearchCapitalBuildContinuation(decoded.success)) {
    return buildLineage === null
      ? Result.succeed({ request: decoded.success.request, buildContinuation: decoded.success, buildLineage: null })
      : Result.fail('research capital build continuation cannot be combined with build lineage')
  }
  if (!isResearchCapitalActivationRequest(decoded.success)) {
    return Result.fail('qualified capital activation is retired')
  }
  return Result.succeed({ request: decoded.success, buildContinuation: null, buildLineage })
}

export const readOnlyExecutionPolicy = (plan: ApplicationPlan): ReadOnlyExecutionPolicy => ({
  brokerIdentity: plan.config.alpaca.identity,
  brokerAccess: BrokerAccess.ReadOnly,
  capitalAuthority: noCapitalAuthority,
})

const capitalActivationRequestIdentityIsCurrent = (
  request: ResearchCapitalActivationRequest,
  plan: ApplicationPlan,
): Result.Result<void, string> => {
  if (request.strategy.protocolHash !== plan.strategyProtocolHash) {
    return Result.fail('capital activation request strategy protocol does not match the current strategy')
  }
  const strategy = plan.strategy.provenance.strategy
  return request.strategy.name === strategy.name &&
    request.strategy.behaviorHash === strategy.behaviorHash &&
    request.strategy.parameterHash === strategy.parameterHash &&
    request.strategy.parameterSchemaVersion === strategy.parameterSchemaVersion
    ? Result.succeed(undefined)
    : Result.fail('capital activation request strategy identity does not match the current strategy')
}

const researchCapitalBrokerBindingIsCurrent = (
  request: ResearchCapitalActivationRequest,
  plan: ApplicationPlan,
): Result.Result<void, string> => {
  if (request.activation.imageRepository !== plan.config.build.imageRepository) {
    return Result.fail('research capital request image repository does not match the current runtime')
  }
  return request.broker.environment === BrokerEnvironment.Sandbox &&
    request.broker.accountId === plan.config.alpaca.expectedAccountId &&
    request.broker.identityHash === plan.config.alpaca.identity.identityHash
    ? Result.succeed(undefined)
    : Result.fail('research capital request broker identity does not match the configured sandbox account')
}

/**
 * Validates the non-build identity needed before durable recovery. This does not authorize fresh activation: callers
 * must immediately prove an existing generation bound to the request, while fresh activation uses the strict build
 * validator below.
 */
export const researchCapitalRecoveryRequestIsCompatible = (
  request: ResearchCapitalActivationRequest,
  plan: ApplicationPlan,
): Result.Result<void, string> => {
  const identity = capitalActivationRequestIdentityIsCurrent(request, plan)
  return Result.isFailure(identity) ? identity : researchCapitalBrokerBindingIsCurrent(request, plan)
}

export const configuredCapitalActivation = (
  plan: ApplicationPlan,
): Result.Result<ConfiguredCapitalActivation | null, string> => {
  const serialized = plan.config.capitalActivationRequestJson
  if (serialized === undefined) {
    return plan.config.execution.brokerAccess === BrokerAccess.Mutation
      ? Result.fail('configured granted capital requires an immutable execution mandate request')
      : Result.succeed(null)
  }
  return decodeConfiguredCapitalActivation(serialized, plan.config.researchCapitalBuildLineageJson).pipe(
    Result.flatMap((configured) =>
      researchCapitalRecoveryRequestIsCompatible(configured.request, plan).pipe(Result.map(() => configured)),
    ),
  )
}

export const researchCapitalActivationRequestIsCurrent = (
  request: ResearchCapitalActivationRequest,
  plan: ApplicationPlan,
  options: {
    readonly buildContinuation?: ResearchCapitalBuildContinuation | null
    readonly buildLineage?: ResearchCapitalBuildLineage | null
  } = {},
): Result.Result<void, string> => {
  const identity = capitalActivationRequestIdentityIsCurrent(request, plan)
  if (Result.isFailure(identity)) return identity
  const requestBuildIsCurrent =
    request.activation.sourceRevision === plan.config.build.sourceRevision &&
    request.activation.imageRepository === plan.config.build.imageRepository &&
    request.activation.imageDigest === plan.config.build.imageDigest
  const continuationAuthorizesCurrentWorker =
    isResearchCapitalActivationRequest(request) &&
    options.buildContinuation !== null &&
    options.buildContinuation !== undefined &&
    options.buildContinuation.request.requestHash === request.requestHash &&
    options.buildContinuation.activation.sourceRevision === plan.config.build.sourceRevision &&
    options.buildContinuation.activation.imageRepository === plan.config.build.imageRepository &&
    options.buildContinuation.activation.imageDigest === plan.config.build.imageDigest
  const buildLineage = options.buildLineage
  const lineageBinding =
    buildLineage !== null && buildLineage !== undefined
      ? researchCapitalBuildLineageIsCurrent(buildLineage, request, {
          sourceRevision: plan.config.build.sourceRevision,
          imageRepository: plan.config.build.imageRepository,
          imageDigest: plan.config.build.imageDigest,
        })
      : null
  if (lineageBinding !== null && Result.isFailure(lineageBinding)) return lineageBinding
  const lineageAuthorizesCurrentWorker = lineageBinding !== null
  if (!requestBuildIsCurrent && !continuationAuthorizesCurrentWorker && !lineageAuthorizesCurrentWorker) {
    return Result.fail('capital activation request is not bound to the current activation build')
  }
  return researchCapitalBrokerBindingIsCurrent(request, plan)
}

const currentActivationBinding = (plan: ApplicationPlan): ResearchCapitalBuildLineage['activation'] => ({
  sourceRevision: plan.config.build.sourceRevision,
  imageRepository: plan.config.build.imageRepository,
  imageDigest: plan.config.build.imageDigest,
})

const researchCapitalGenerationBinding = (
  request: ResearchCapitalActivationRequest,
  activation: ResearchCapitalBuildLineage['activation'],
  sourceGenerationHash: string,
  generation: ResearchCapitalGrantGeneration,
  buildContinuation: ResearchCapitalBuildContinuation | null,
  buildLineage: ResearchCapitalBuildLineage | null,
): Result.Result<void, string> => {
  if (buildContinuation !== null) {
    return researchCapitalBuildContinuationIsBound(buildContinuation, sourceGenerationHash, generation)
  }
  if (buildLineage !== null) {
    return researchCapitalGenerationIsBoundToBuildLineage(
      buildLineage,
      request,
      activation,
      sourceGenerationHash,
      generation,
    )
  }
  return researchCapitalGenerationIsBoundToRequest(request, sourceGenerationHash, generation)
}

export const readBoundCapitalActivationGeneration = (
  plan: ApplicationPlan,
  request: ResearchCapitalActivationRequest,
  buildContinuation: ResearchCapitalBuildContinuation | null,
  buildLineage: ResearchCapitalBuildLineage | null,
  authorityStore: Pick<AuthorityGenerationStoreShape, 'readAuthorityState' | 'readResearchAuthorityGeneration'>,
): Effect.Effect<ResearchCapitalGrantGeneration, OperationalError> =>
  Effect.gen(function* () {
    const authority = yield* authorityStore.readAuthorityState.pipe(
      Effect.mapError((cause) => capitalActivationOperationalError('durable capital authority read failed', cause)),
    )
    if (authority.maximum !== Authority.Execution) {
      return yield* capitalActivationOperationalError('durable capital recovery requires mutation-capable authority')
    }
    const closeAuthorityIsBound =
      (authority.effective === Authority.Execution && authority.kill === KillState.Clear) ||
      (authority.effective === Authority.Observe && authority.kill === KillState.Active)
    if (!closeAuthorityIsBound) {
      return yield* capitalActivationOperationalError(
        'durable capital recovery requires clear mutation or active OBSERVE close authority',
      )
    }
    const generation = yield* authorityStore
      .readResearchAuthorityGeneration(authority.generationHash)
      .pipe(
        Effect.mapError((cause) => capitalActivationOperationalError('durable capital generation read failed', cause)),
      )
    if (generation === undefined) {
      return yield* capitalActivationOperationalError('durable research capital history is missing')
    }
    const binding = researchCapitalGenerationBinding(
      request,
      currentActivationBinding(plan),
      generation.previousGenerationHash,
      generation,
      buildContinuation,
      buildLineage,
    )
    yield* Effect.fromResult(binding).pipe(Effect.mapError((message) => capitalActivationOperationalError(message)))
    return generation
  })

export const validateResearchCapitalPreflight = (
  request: ResearchCapitalActivationRequest,
  account: ReconciledBrokerState,
): Result.Result<void, string> =>
  request.broker.environment === BrokerEnvironment.Sandbox &&
  account.account.accountId === request.broker.accountId &&
  account.reconciliation.accountId === request.broker.accountId &&
  account.reconciliation.status === ReconciliationStatus.Exact &&
  account.unknownOrderCount === 0 &&
  account.orders.filter((order) =>
    [OrderStatus.New, OrderStatus.PartiallyFilled, OrderStatus.Pending].includes(order.status),
  ).length === request.limits.maxOpenOrders &&
  account.positions.length === request.limits.maxPositions
    ? Result.succeed(undefined)
    : Result.fail('research capital preflight requires the exact empty sandbox account')

export const validateResearchCapitalRiskPolicy = (
  plan: ApplicationPlan,
  request: ResearchCapitalActivationRequest,
): Effect.Effect<void, OperationalError> =>
  Effect.gen(function* () {
    const policy = strategyExecutionRiskPolicy(
      request.broker.accountId,
      plan.strategy,
      request.broker.environment,
      request.riskPolicyHash,
    )
    if (Result.isFailure(policy)) {
      const contract = makeBuildContractRiskPolicy(strategyTradingProtocol(plan.strategy).universe).pipe(
        Result.flatMap(canonicalHashV1Result),
      )
      return yield* capitalActivationOperationalError(
        Result.isSuccess(contract) && contract.success === request.riskPolicyHash
          ? 'research capital request uses the image build contract risk policy'
          : 'source-controlled capital risk policy is invalid',
        policy.failure,
      )
    }
    const hash = canonicalHashV1Result(policy.success)
    if (Result.isFailure(hash))
      return yield* capitalActivationOperationalError(
        'source-controlled capital risk policy hashing failed',
        hash.failure,
      )
    if (hash.success !== request.riskPolicyHash)
      return yield* capitalActivationOperationalError(
        'research capital request is not bound to the current risk policy',
      )
  })

/** Identity/build validation is fatal; rejected capital risk remains an explicit blocker on read-only reconciliation. */
export const validateHeldObserveCapitalConfiguration = (
  plan: ApplicationPlan,
  configured: ConfiguredCapitalActivation,
): Effect.Effect<'Approved' | 'Rejected', OperationalError> =>
  Effect.gen(function* () {
    if (configured.buildContinuation !== null)
      return yield* capitalActivationOperationalError(
        'research capital build continuation requires the exact active generation',
      )
    yield* Effect.fromResult(researchCapitalActivationRequestIsCurrent(configured.request, plan, configured)).pipe(
      Effect.mapError((message) => capitalActivationOperationalError(message)),
    )
    return yield* validateResearchCapitalRiskPolicy(plan, configured.request).pipe(
      Effect.match({ onFailure: () => 'Rejected' as const, onSuccess: () => 'Approved' as const }),
    )
  })

export const validateActivatedResearchAuthority = (authority: AuthorityState): Result.Result<void, string> =>
  executionAuthorityDisposition(authority) === 'ExecutionClear'
    ? Result.succeed(undefined)
    : Result.fail('research capital activation did not return clear effective mutation authority')

export const readCurrentResearchCapitalGeneration = (
  authority: AuthorityState,
  authorityStore: Pick<AuthorityGenerationStoreShape, 'readResearchAuthorityGeneration'>,
): Effect.Effect<ResearchCapitalGrantGeneration | undefined, OperationalError> => {
  if (authority.maximum !== Authority.Execution) return Effect.as(Effect.void, undefined)
  return authorityStore.readResearchAuthorityGeneration(authority.generationHash).pipe(
    Effect.mapError((cause) => capitalActivationOperationalError('research capital generation read failed', cause)),
    Effect.flatMap((generation) =>
      generation === undefined
        ? Effect.fail(capitalActivationOperationalError('durable research capital history is missing'))
        : Effect.succeed(generation),
    ),
  )
}

export const prepareResearchCapitalActivation = (
  plan: ApplicationPlan,
  request: ResearchCapitalActivationRequest,
  buildLineage: ResearchCapitalBuildLineage | null,
  sourceGenerationHash: string,
  account: ReconciledBrokerState,
  authorityStore: Pick<AuthorityGenerationStoreShape, 'readAuthorityState' | 'readResearchAuthorityGeneration'>,
  lifecycle: CapitalGrantLifecycleStoreShape,
): Effect.Effect<ResearchCapitalGrantGeneration, OperationalError> =>
  Effect.gen(function* () {
    yield* Effect.fromResult(researchCapitalActivationRequestIsCurrent(request, plan, { buildLineage })).pipe(
      Effect.mapError((message) => capitalActivationOperationalError(message)),
    )
    yield* Effect.fromResult(validateResearchCapitalPreflight(request, account)).pipe(
      Effect.mapError((message) => capitalActivationOperationalError(message)),
    )
    yield* validateResearchCapitalRiskPolicy(plan, request)

    const proof = researchCapitalGrantProof(request, buildLineage?.activation)
    const authority = yield* lifecycle
      .activateResearchCapitalGrant(proof, sourceGenerationHash)
      .pipe(
        Effect.mapError((cause) =>
          capitalActivationOperationalError('research capital generation activation failed', cause),
        ),
      )
    yield* Effect.fromResult(validateActivatedResearchAuthority(authority)).pipe(
      Effect.mapError((message) => capitalActivationOperationalError(message)),
    )
    return yield* readBoundCapitalActivationGeneration(plan, request, null, buildLineage, authorityStore).pipe(
      Effect.flatMap((generation) =>
        generation.schemaVersion === legacyAuthorityGenerationV3SchemaVersion
          ? Effect.succeed(generation)
          : Effect.fail(capitalActivationOperationalError('research capital activation loaded qualified history')),
      ),
    )
  })

interface CapitalActivationReconciliationObservation {
  readonly report: {
    readonly reconciliation: {
      readonly status: ReconciliationStatus
    }
  }
}

export const refreshResearchCapitalActivationReconciliation = <
  A extends CapitalActivationReconciliationObservation,
  E,
  R,
>(
  reconcile: Effect.Effect<A, E, R>,
  operationTimeoutMs: number,
): Effect.Effect<A, OperationalError, R> =>
  reconcile.pipe(
    Effect.timeoutOrElse({
      duration: operationTimeoutMs,
      orElse: () =>
        Effect.fail(capitalActivationOperationalError('research capital pre-activation reconciliation timed out')),
    }),
    Effect.mapError((cause) =>
      capitalActivationOperationalError('research capital pre-activation reconciliation failed', cause),
    ),
    Effect.flatMap((result) =>
      result.report.reconciliation.status === ReconciliationStatus.Exact
        ? Effect.succeed(result)
        : Effect.fail(
            capitalActivationOperationalError(
              'research capital pre-activation reconciliation was not exact',
              new CapitalActivationReconciliationNotExact({ status: result.report.reconciliation.status }),
            ),
          ),
    ),
  )

export const prepareOrRecoverResearchCapitalActivation = (
  plan: ApplicationPlan,
  request: ResearchCapitalActivationRequest,
  buildContinuation: ResearchCapitalBuildContinuation | null,
  buildLineage: ResearchCapitalBuildLineage | null,
  authorityStore: AuthorityGenerationStoreShape,
  lifecycle: CapitalGrantLifecycleStoreShape,
  reconcile: Effect.Effect<ReconciliationPassResult, ReconciliationPassError | OperationalError>,
  operationTimeoutMs: number,
): Effect.Effect<ResearchCapitalGrantGeneration, OperationalError> =>
  Effect.gen(function* () {
    yield* Effect.fromResult(researchCapitalRecoveryRequestIsCompatible(request, plan)).pipe(
      Effect.mapError((message) => capitalActivationOperationalError(message)),
    )
    const readAuthorityState = authorityStore.readAuthorityState
    const authority = yield* readAuthorityState.pipe(
      Effect.mapError((cause) => capitalActivationOperationalError('research capital authority read failed', cause)),
    )
    const currentGeneration = yield* readCurrentResearchCapitalGeneration(authority, authorityStore)
    const currentSourceGenerationHash = currentGeneration?.previousGenerationHash ?? authority.generationHash
    if (authority.maximum === Authority.Observe) {
      const replayed = yield* authorityStore
        .ensureAuthorityGeneration({ generationHash: authority.generationHash, maximum: Authority.Observe })
        .pipe(
          Effect.mapError((cause) =>
            capitalActivationOperationalError('research capital current OBSERVE generation validation failed', cause),
          ),
        )
      if (
        replayed.generationHash !== authority.generationHash ||
        replayed.maximum !== authority.maximum ||
        replayed.effective !== authority.effective ||
        replayed.kill !== authority.kill ||
        replayed.version !== authority.version
      ) {
        return yield* capitalActivationOperationalError(
          'research capital current OBSERVE generation changed during validation',
        )
      }
    }
    const currentGenerationMatchesRequest =
      currentGeneration !== undefined &&
      Result.isSuccess(
        researchCapitalGenerationBinding(
          request,
          currentActivationBinding(plan),
          currentSourceGenerationHash,
          currentGeneration,
          buildContinuation,
          buildLineage,
        ),
      )
    const decision = yield* Effect.fromResult(
      decideExecutionMandateAuthority({
        generationHash: authority.generationHash,
        version: authority.version,
        requestHash: request.requestHash,
        sourceGenerationHash: currentSourceGenerationHash,
        currentGenerationMatchesRequest,
        maximum: authority.maximum,
        effective: authority.effective,
        kill: authority.kill,
        ...(authority.reason === undefined ? {} : { reason: authority.reason }),
      }),
    ).pipe(
      Effect.mapError((cause) =>
        capitalActivationOperationalError('research capital authority does not match this mandate', cause),
      ),
    )
    const currentReconciliationRecovery =
      decision._tag === 'Rearm' &&
      authority.reason === reconciliationIncompleteRestrictionReason &&
      currentGenerationMatchesRequest &&
      currentGeneration !== undefined
    const currentPreflightStoreRecovery =
      decision._tag === 'Rearm' &&
      isExecutionCyclePreflightStoreRestriction(authority.reason) &&
      currentGenerationMatchesRequest &&
      currentGeneration !== undefined
    const currentRestrictedSourceRecovery = currentReconciliationRecovery || currentPreflightStoreRecovery
    if (
      buildContinuation !== null &&
      decision._tag !== 'Resume' &&
      decision._tag !== 'ResumeRestricted' &&
      !currentRestrictedSourceRecovery
    ) {
      return yield* capitalActivationOperationalError(
        'research capital build continuation requires the exact active generation',
      )
    }
    // A bound PAPER generation already owns its accepted orders. Reconciliation failure must not prevent
    // constructing its restricted recovery driver; build continuations also defer directly to current recovery.
    if (currentReconciliationRecovery || (buildContinuation !== null && currentPreflightStoreRecovery)) {
      if (currentGeneration === undefined) {
        return yield* capitalActivationOperationalError('research capital reconciliation recovery lost durable history')
      }
      return currentGeneration
    }
    const activationRequired = decision._tag === 'Activate' || decision._tag === 'Rearm'
    if (activationRequired) {
      yield* Effect.fromResult(researchCapitalActivationRequestIsCurrent(request, plan, { buildLineage })).pipe(
        Effect.mapError((message) => capitalActivationOperationalError(message)),
      )
      // Reject a stale policy before reconciliation or any successor-authority rearm can change the hold.
      yield* validateResearchCapitalRiskPolicy(plan, request)
    }
    let activationSourceGenerationHash = currentSourceGenerationHash
    const activationReconciliation = activationRequired
      ? yield* refreshResearchCapitalActivationReconciliation(reconcile, operationTimeoutMs)
      : undefined
    if (decision._tag === 'Rearm') {
      let authorityState = getNextSnapshot(
        runtimeAuthorityDriverMachine,
        initialTransition(runtimeAuthorityDriverMachine)[0],
        { type: 'REARM' },
      )
      if (decision.feeRecoveryGenerationHash !== undefined) {
        activationSourceGenerationHash = decision.feeRecoveryGenerationHash
        if (activationReconciliation === undefined)
          return yield* capitalActivationOperationalError('fee recovery requires fresh reconciliation')
        yield* Effect.fromResult(validateResearchCapitalPreflight(request, activationReconciliation.brokerState)).pipe(
          Effect.mapError((message) => capitalActivationOperationalError(message)),
        )
      } else {
        activationSourceGenerationHash = yield* Effect.fromResult(
          executionObserveSuccessorGenerationHash({ previousExecutionGenerationHash: authority.generationHash }),
        ).pipe(
          Effect.mapError((cause) =>
            capitalActivationOperationalError('research capital OBSERVE successor hashing failed', cause),
          ),
        )
      }
      const rearmResolution = yield* authorityStore
        .ensureAuthorityGeneration({
          generationHash: activationSourceGenerationHash,
          maximum: Authority.Observe,
          ...(decision.feeRecoveryGenerationHash === undefined ? {} : { feeRecoveryRequestHash: request.requestHash }),
          ...(currentRestrictedSourceRecovery && currentGeneration !== undefined
            ? { preserveCyclePlanHash: currentGeneration.proofPlanHash }
            : {}),
        })
        .pipe(
          Effect.map((rearmed) => ({ _tag: 'Rearmed' as const, rearmed })),
          Effect.catch((cause) => {
            if (!currentRestrictedSourceRecovery || currentGeneration === undefined) {
              authorityState = getNextSnapshot(runtimeAuthorityDriverMachine, authorityState, { type: 'REARM_FAILED' })
              return Effect.fail(
                capitalActivationOperationalError('research capital source authority rearm failed', cause),
              )
            }
            return readAuthorityState.pipe(
              Effect.mapError((readCause) => {
                authorityState = getNextSnapshot(runtimeAuthorityDriverMachine, authorityState, {
                  type: 'REARM_FAILED',
                })
                return capitalActivationOperationalError(
                  'research capital deferred recovery authority read failed',
                  readCause,
                )
              }),
              Effect.flatMap((current) => {
                if (
                  current.generationHash === authority.generationHash &&
                  current.maximum === authority.maximum &&
                  current.effective === authority.effective &&
                  current.kill === authority.kill &&
                  current.reason === authority.reason &&
                  current.version === authority.version &&
                  current.updatedAt === authority.updatedAt
                ) {
                  authorityState = getNextSnapshot(runtimeAuthorityDriverMachine, authorityState, {
                    type: 'DEFERRED_CLOSE_ONLY',
                  })
                  return Effect.logWarning(
                    'Bayn deferred reconciliation rearm to the current cycle recovery owner',
                  ).pipe(
                    Effect.annotateLogs({
                      service: 'bayn',
                      generationHash: authority.generationHash,
                      authorityReason: authority.reason,
                      driverState: authorityState.value,
                    }),
                    Effect.as({ _tag: 'RecoverCurrent' as const, generation: currentGeneration }),
                  )
                }
                authorityState = getNextSnapshot(runtimeAuthorityDriverMachine, authorityState, {
                  type: 'REARM_FAILED',
                })
                return Effect.fail(
                  capitalActivationOperationalError(
                    'research capital authority changed while reconciliation rearm was deferred',
                    cause,
                  ),
                )
              }),
            )
          }),
        )
      if (rearmResolution._tag === 'RecoverCurrent') return rearmResolution.generation
      authorityState = getNextSnapshot(runtimeAuthorityDriverMachine, authorityState, {
        type: 'REARMED_EXECUTION_MUTATION',
      })
      const rearmed = rearmResolution.rearmed
      if (
        rearmed.generationHash !== activationSourceGenerationHash ||
        rearmed.maximum !== Authority.Observe ||
        rearmed.effective !== Authority.Observe ||
        rearmed.kill !== KillState.Clear
      ) {
        return yield* capitalActivationOperationalError(
          'research capital source authority rearm did not return clear OBSERVE',
        )
      }
    }
    if (activationReconciliation !== undefined) {
      return yield* prepareResearchCapitalActivation(
        plan,
        request,
        buildLineage,
        activationSourceGenerationHash,
        activationReconciliation.brokerState,
        authorityStore,
        lifecycle,
      )
    }
    const generation =
      currentGeneration ?? (yield* capitalActivationOperationalError('research capital recovery lost durable history'))
    if (buildContinuation !== null) {
      const restricted = decision._tag === 'ResumeRestricted'
      yield* Effect.logInfo(
        restricted
          ? 'Bayn capital build continuation resumed a restricted active generation for recovery'
          : 'Bayn capital build continuation resumed the active generation',
      ).pipe(
        Effect.annotateLogs({
          service: 'bayn',
          activationMode: restricted ? 'RECOVERY_ONLY' : 'ACTIVE',
          continuationHash: buildContinuation.continuationHash,
          generationHash: generation.generationHash,
          sourceRevision: plan.config.build.sourceRevision,
          imageDigest: plan.config.build.imageDigest,
          ...(restricted ? { authorityReason: authority.reason ?? 'unknown' } : {}),
        }),
      )
    }
    return generation
  })

export const pendingCapitalActivation = (
  state: Ref.Ref<RuntimeState>,
  request: ResearchCapitalActivationRequest | null,
  reason: Extract<NonNullable<RuntimeState['capitalActivation']>, { readonly _tag: 'Pending' }>['reason'],
): Effect.Effect<void> =>
  Ref.update(state, (current) =>
    projectCapitalReadback(current, {
      type: 'UNAVAILABLE',
      observation: { _tag: 'Pending', requestHash: request?.requestHash ?? null, reason },
    }),
  )

export const realizedCapitalActivation = (
  state: Ref.Ref<RuntimeState>,
  request: ResearchCapitalActivationRequest,
  generationHash: string,
): Effect.Effect<void> =>
  Ref.update(state, (current) =>
    projectCapitalReadback(current, {
      type: 'VERIFIED',
      observation: {
        _tag: 'Realized',
        requestHash: request.requestHash,
        generationHash,
        grant: 'Research',
        scope: 'Standing',
      },
    }),
  )
