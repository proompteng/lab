import { restateServicePrefixConfig } from '../restate/execution-service-names'
import { PgClient } from '@effect/sql-pg'
import { Config, Effect, Ref, Result } from 'effect'
import { HttpClient } from 'effect/http'

import { makeApplicationPlan, type ApplicationPlan } from '../app'
import { BrokerRead } from '../broker/alpaca/model'
import type { LoadedRuntimeConfig } from '../config/model'
import { CycleObservability } from '../cycle/store/observability'
import { ExecutionStoreError, type AuthorityGenerationStoreShape } from '../db/execution-store/contract'
import { postgresHealthCheck } from '../db/postgres-client'
import { makeAuthorityPostgres } from '../db/execution-store/authority-shared'
import { makeObserveAuthorityInterpreter } from '../db/execution-store/observe-authority'
import { ExecutionControllerStatusStore } from '../execution/controller-status'
import { BrokerAccess } from '../execution/authority'
import { checkHealth } from '../health/program'
import { makeExecutionControllerHealthReader } from '../health/controller-client'
import { type CycleObservationBinding } from '../health/model'
import { serveHttp } from '../http'
import { Journal } from '../ledger'
import { initialState, type RuntimeState } from '../runtime-state'
import { observeCycleGenerationHash } from '../execution/capital-grant-algebra'
import { InternalHttpOriginSchema } from '../restate/restate-invocation-client'
import {
  decodeConfiguredCapitalActivation,
  pendingCapitalActivation,
  readBoundCapitalActivationGeneration,
  readOnlyExecutionPolicy,
  realizedCapitalActivation,
  researchCapitalRecoveryRequestIsCompatible,
  type ConfiguredCapitalActivation,
} from './capital-activation'

const readOnlyPlan = (plan: ApplicationPlan): ApplicationPlan => {
  const config = {
    ...plan.config,
    execution: readOnlyExecutionPolicy(plan),
  } as Extract<LoadedRuntimeConfig, { readonly runtimeMode: 'AutonomousService' }>
  return makeApplicationPlan({
    config,
    parameterHash: plan.parameterHash,
    strategy: plan.strategy,
    strategyProtocolHash: plan.strategyProtocolHash,
  }) as ApplicationPlan
}

const configuredCapitalActivation = (
  serialized: string | undefined,
  serializedBuildLineage: string | undefined,
): Result.Result<ConfiguredCapitalActivation | null, string> =>
  serialized === undefined
    ? Result.succeed(null)
    : decodeConfiguredCapitalActivation(serialized, serializedBuildLineage)

export interface ReadOnlyCapitalActivationStore {
  readonly authority: Pick<AuthorityGenerationStoreShape, 'readAuthorityState' | 'readResearchAuthorityGeneration'>
}

const makeReadOnlyCapitalActivationStore = (
  plan: ApplicationPlan,
  sql: PgClient.PgClient,
): ReadOnlyCapitalActivationStore => ({
  authority: makeObserveAuthorityInterpreter(sql, makeAuthorityPostgres(sql), plan.config.alpaca.identity),
})

const logActivationUnavailable = (reason: string, cause?: unknown): Effect.Effect<void> =>
  (cause === undefined
    ? Effect.logWarning('Bayn read-only capital projection remains unavailable')
    : Effect.logWarning('Bayn read-only capital projection remains unavailable', cause)
  ).pipe(
    Effect.annotateLogs({
      service: 'bayn',
      component: 'capital-activation',
      mode: 'read-only-status',
      reason,
    }),
  )

export const refreshReadOnlyCapitalActivation = (
  plan: ApplicationPlan,
  configured: Result.Result<ConfiguredCapitalActivation | null, string>,
  state: Ref.Ref<RuntimeState>,
  store: ReadOnlyCapitalActivationStore,
): Effect.Effect<void> => {
  const publishUnavailable = (reason: string, cause?: unknown): Effect.Effect<void> =>
    Effect.gen(function* () {
      const request = Result.isSuccess(configured) ? (configured.success?.request ?? null) : null
      yield* pendingCapitalActivation(state, request, 'PREPARATION_FAILED')
      yield* logActivationUnavailable(reason, cause)
    })

  return Effect.gen(function* () {
    const startupState = yield* Ref.get(state)
    if (startupState.status === 'FAILED') return
    if (Result.isFailure(configured)) {
      yield* pendingCapitalActivation(state, null, 'REQUEST_INVALID')
      return yield* logActivationUnavailable('REQUEST_INVALID')
    }
    if (configured.success === null) {
      if (plan.config.execution.brokerAccess === BrokerAccess.Mutation) {
        yield* pendingCapitalActivation(state, null, 'REQUEST_INVALID')
        yield* logActivationUnavailable('REQUEST_MISSING')
      }
      return
    }

    const observePlan = readOnlyPlan(plan)
    const { request, buildContinuation, buildLineage } = configured.success
    const currentRequest = researchCapitalRecoveryRequestIsCompatible(request, observePlan)
    if (Result.isFailure(currentRequest)) {
      yield* pendingCapitalActivation(state, request, 'PREPARATION_FAILED')
      return yield* logActivationUnavailable('REQUEST_NOT_CURRENT')
    }

    const generation = yield* readBoundCapitalActivationGeneration(
      observePlan,
      request,
      buildContinuation,
      buildLineage,
      store.authority,
    )
    yield* realizedCapitalActivation(state, request, generation.generationHash)
  }).pipe(
    Effect.timeoutOrElse({
      duration: plan.config.operationTimeoutMs,
      orElse: () => publishUnavailable('DURABLE_PROJECTION_TIMEOUT'),
    }),
    Effect.catch((cause) => publishUnavailable('DURABLE_PROJECTION_UNAVAILABLE', cause)),
    Effect.withLogSpan('read-only-capital-projection'),
  )
}

export const readOnlyCycleObservationId = (
  configured: Result.Result<ConfiguredCapitalActivation | null, string>,
): string | undefined => {
  if (Result.isFailure(configured)) return undefined
  if (configured.success === null) return undefined
  return configured.success.request.grant.planHash
}

export const resolveReadOnlyCycleObservationId = (
  configured: Result.Result<ConfiguredCapitalActivation | null, string>,
  activationRequestRequired: boolean,
  authority: Pick<AuthorityGenerationStoreShape, 'readAuthorityState'>,
): Effect.Effect<CycleObservationBinding, ExecutionStoreError> => {
  const configuredId = readOnlyCycleObservationId(configured)
  if (
    configuredId !== undefined ||
    Result.isFailure(configured) ||
    configured.success !== null ||
    activationRequestRequired
  ) {
    return Effect.succeed(
      configuredId === undefined
        ? { _tag: 'Unavailable' as const }
        : { _tag: 'Exact' as const, bindingId: configuredId },
    )
  }
  const readAuthorityState = authority.readAuthorityState
  return readAuthorityState.pipe(
    Effect.flatMap((current) =>
      Effect.fromResult(observeCycleGenerationHash(current)).pipe(
        Effect.mapError(
          (message) =>
            new ExecutionStoreError({
              operation: 'authority',
              failure: 'invariant',
              message,
            }),
        ),
        Effect.map((bindingId): CycleObservationBinding => ({ _tag: 'Exact', bindingId })),
      ),
    ),
  )
}

export const resolveReadOnlyCycleObservationIdForHealth = (
  configured: Result.Result<ConfiguredCapitalActivation | null, string>,
  activationRequestRequired: boolean,
  authority: Pick<AuthorityGenerationStoreShape, 'readAuthorityState'>,
  operationTimeoutMs: number,
): Effect.Effect<CycleObservationBinding> =>
  resolveReadOnlyCycleObservationId(configured, activationRequestRequired, authority).pipe(
    Effect.timeoutOrElse({
      duration: operationTimeoutMs,
      orElse: () =>
        logActivationUnavailable('AUTHORITY_STATE_TIMEOUT').pipe(Effect.as({ _tag: 'Unavailable' as const })),
    }),
    Effect.catch((cause) =>
      logActivationUnavailable('AUTHORITY_STATE_UNAVAILABLE', cause).pipe(Effect.as({ _tag: 'Unavailable' as const })),
    ),
  )

export const statusHealthRetryIntervalMs = 5_000

export const statusReadinessDependenciesAvailable = (state: RuntimeState): boolean =>
  (state.status === 'READY' || state.status === 'DEGRADED') &&
  (['postgresql', 'tigerBeetle', 'cycle'] as const).every(
    (name) => state.health.dependencies[name].status === 'AVAILABLE',
  )

export const healthPassDelayMs = (state: RuntimeState, healthIntervalMs: number, jitterUnit: number): number => {
  const clamped = Number.isFinite(jitterUnit) ? Math.min(1, Math.max(0, jitterUnit)) : 1
  const baseMs =
    state.status === 'FAILED' || statusReadinessDependenciesAvailable(state)
      ? healthIntervalMs
      : Math.min(healthIntervalMs, statusHealthRetryIntervalMs)
  // Downward-only jitter staggers replicas and speeds recovery without ever exceeding healthIntervalMs.
  return Math.max(1, Math.round(baseMs * (0.75 + 0.25 * clamped)))
}

export const readOnlyExecutionControllerBinding = (
  plan: ApplicationPlan,
): { readonly controllerKey: string; readonly planHash: string } | undefined => {
  const planHash = plan.config.expectedExecutionControllerPlanHash
  return planHash === undefined
    ? undefined
    : {
        controllerKey: plan.config.alpaca.identity.identityHash,
        planHash,
      }
}

export const runReadOnlyAutonomousStatusService = (plan: ApplicationPlan) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const journal = yield* Journal
    const cycleObservability = yield* CycleObservability
    const controllerStatus = yield* ExecutionControllerStatusStore
    const brokerRead = yield* BrokerRead
    const observePlan = readOnlyPlan(plan)
    const configured = configuredCapitalActivation(
      plan.config.capitalActivationRequestJson,
      plan.config.researchCapitalBuildLineageJson,
    )
    const activationStore = makeReadOnlyCapitalActivationStore(observePlan, sql)
    const activationRequestRequired = plan.config.execution.brokerAccess === BrokerAccess.Mutation
    const controller = readOnlyExecutionControllerBinding(plan)
    const controllerProbe =
      controller === undefined
        ? undefined
        : {
            controllerKey: controller.controllerKey,
            read: makeExecutionControllerHealthReader(
              yield* HttpClient.HttpClient,
              yield* Config.schema(InternalHttpOriginSchema, 'RESTATE_INGRESS_ORIGIN'),
              controllerStatus.read,
              observePlan.config.operationTimeoutMs,
              yield* restateServicePrefixConfig,
            ),
          }
    const state = yield* Ref.make(
      initialState({
        broker: {
          expectedAccountId: plan.config.alpaca.expectedAccountId,
          executionEligible: false,
          executionDisabledReason: 'BROKER_ACCESS_READ_ONLY',
        },
        autonomousCycleLoopConfigured: true,
        autonomousCycleLoopOwner: 'Restate',
        ...(controller === undefined ? {} : { executionController: controller }),
      }),
    )
    const dependencies = { journal, postgresql: postgresHealthCheck(sql), cycleObservability }
    yield* refreshReadOnlyCapitalActivation(plan, configured, state, activationStore)
    yield* serveHttp(observePlan.config, state, observePlan.strategy.provenance, observePlan.config.build.verification)

    const healthPass = refreshReadOnlyCapitalActivation(plan, configured, state, activationStore).pipe(
      Effect.andThen(Ref.get(state)),
      Effect.flatMap((current) =>
        resolveReadOnlyCycleObservationIdForHealth(
          configured,
          activationRequestRequired,
          activationStore.authority,
          observePlan.config.operationTimeoutMs,
        ).pipe(
          Effect.flatMap((cycleObservation) =>
            checkHealth(
              observePlan.config,
              state,
              dependencies,
              {
                read: brokerRead,
                expectedAccountId: observePlan.config.alpaca.expectedAccountId,
                executionEligible: current.capitalActivation?._tag === 'Realized',
                executionDisabledReason:
                  current.capitalActivation?._tag === 'Realized' ? null : 'BROKER_ACCESS_READ_ONLY',
              },
              undefined,
              cycleObservation,
              controllerProbe,
            ),
          ),
        ),
      ),
    )
    yield* Effect.forever(
      healthPass.pipe(
        Effect.andThen(Ref.get(state)),
        Effect.flatMap((current) =>
          Effect.sync(Math.random).pipe(
            Effect.flatMap((jitter) =>
              Effect.sleep(healthPassDelayMs(current, observePlan.config.healthIntervalMs, jitter)),
            ),
          ),
        ),
      ),
    ).pipe(Effect.forkScoped({ startImmediately: true }))
    return yield* Effect.never
  }).pipe(Effect.scoped)
