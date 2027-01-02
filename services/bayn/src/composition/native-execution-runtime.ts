import { isIntradayAlphaObservation } from '../strategy/intraday-alpha/observation'
import { PgClient } from '@effect/sql-pg'
import {
  Cause,
  Clock,
  Context,
  Data,
  Effect,
  Exit,
  Layer,
  Logger,
  ManagedRuntime,
  Metric,
  Option,
  Result,
  Scope,
  ScopedRef,
  Semaphore,
  Tracer,
} from 'effect'

import type { ApplicationPlan } from '../app'
import { operationalError, type OperationalError } from '../errors'
import type { CycleRunnerError } from '../cycle/runner/model'
import type { ExecutionBuild } from '../build'
import {
  maximumRetainedAlphaObservationReferences,
  maximumRetainedJevObservationReferences,
  type RetainedAutonomousCyclePassObservation,
} from '../cycle/runner/pass-observation'
import { CandidateObservationStore } from '../observe-composition/candidate-observation'
import { JevBatchStore } from '../jev/batch-evaluation'
import type { JevClient } from '../jev/client'
import {
  maximumDispatchedExitAdvicePerTick,
  type ExitAdviceStepDispatch,
  type JevExitAdviceStore,
} from '../jev/exit-advice'
import {
  CurrentExitAdviceAsyncDispatcher,
  executeJevExitAdviceInference,
  type ExitAdviceAsyncDispatchCollector,
} from '../jev/exit-consultation'
import { JevInferenceWorkStore, executeJevInferenceWork } from '../jev/inference-work'
import type { JevInferenceController } from '../jev/inference-work'
import type { EntryInferenceRuntime } from '../restate/restate-entry-inference'
import type { ExitAdviceInferenceRuntime } from '../restate/restate-exit-advice-inference'
import {
  ExecutionControllerOutcome,
  ExecutionControllerStatusStore,
  executionControllerStatusHasCompletion,
  type ExecutionControllerStatus,
  type ExecutionControllerStatusStoreError,
  type ExecutionControllerStatusStoreShape,
  type ExecutionControllerStatusWithCompletion,
} from '../execution/controller-status'
import { advanceExecutionOnce, TransientExecutionFailure, type AdvanceExecutionCommand } from '../execution/advance'
import {
  decodeExecutionAdvanceStepResult,
  summarizeExecutionAdvanceObservation,
  type ExecutionAdvanceStepResult,
  type ExecutionControllerState,
} from '../execution/controller'
import { executionControllerPlanHash } from '../execution/controller-plan'
import { type RecoveryFirstCycleAdvance, type RecoveryFirstRuntime } from '../observe-composition/model'
import { currentOpenTelemetryLogAnnotations, currentOpenTelemetryParentSpan } from '../restate/restate-telemetry'
import type { NativeExecutionRuntime, ExecutionControllerConfig } from '../restate/restate-execution-controller'
import { currentUtcInstant, utcInstantFromEpochMillis } from '../time'
import { makeExecutionCycleDriver } from './autonomous-runtime'
import { nativeActivationPreflight } from './native-activation-preflight'
import { previousConfiguredController, selectConfiguredBrokerAccount } from '../db/execution-store/observe-authority'
import {
  AutonomousWorkerApplicationResourcesLive,
  ExecutionControllerStatusResourceLive,
  JevRuntimeResourcesLive,
  WorkerMarketProjectionLive,
  type JevRuntimeServices,
} from './resources'
import { KafkaMarketProjection } from '../market-data/streaming/kafka'
import { kafkaHandoffReadiness, KafkaHandoffReadiness } from '../market-data/streaming/bootstrap'
import { AuthorityGenerationStore } from '../db/execution-store/contract'
import { awaitJevInferenceDispatch, type JevInferenceDispatchListener } from '../db/jev-inference-work-postgres'
import { IntradayMarketData } from '../market-data/intraday/model'
import { BaynFeatureFlagsService } from '../feature-flags/service'

export class NativeExecutionRuntimeError extends Data.TaggedError('NativeExecutionRuntimeError')<{
  readonly operation: 'binding' | 'dispose' | 'initialize'
  readonly message: string
  readonly cause?: unknown
}> {}

export interface NativeExecutionRuntimeResource {
  readonly config: ExecutionControllerConfig
  readonly runtime: NativeExecutionRuntime
  readonly inferenceRuntime: EntryInferenceRuntime
  readonly exitAdviceInferenceRuntime: ExitAdviceInferenceRuntime
  readonly readMarketReadiness: () => Promise<boolean>
  readonly startMarketWakeups: typeof KafkaMarketProjection.Service.startWakeups
}

export const nativeExecutionRuntimeInitializationTimeoutMs = (operationTimeoutMs: number): number =>
  operationTimeoutMs * 5

export type BoundRecoveryFirstCycleDriver = {
  readonly advance: Effect.Effect<RecoveryFirstCycleAdvance, CycleRunnerError | OperationalError>
  readonly nextDelayMs: number
}

export class ExecutionCycleDriver extends Context.Service<ExecutionCycleDriver, BoundRecoveryFirstCycleDriver>()(
  '@proompteng/bayn/composition/native-execution-runtime/ExecutionCycleDriver',
) {}

interface ExecutionEffectRunner {
  readonly runPromise: <A, E>(effect: Effect.Effect<A, E>, options?: { readonly signal?: AbortSignal }) => Promise<A>
}

const runtimeError = (
  operation: NativeExecutionRuntimeError['operation'],
  message: string,
  cause?: unknown,
): NativeExecutionRuntimeError => new NativeExecutionRuntimeError({ operation, message, cause })

export const executionControllerConfig = (
  plan: ApplicationPlan,
): Result.Result<ExecutionControllerConfig, NativeExecutionRuntimeError> =>
  Result.succeed({
    controllerKey: plan.config.alpaca.identity.identityHash,
    operationTimeoutMs: plan.config.operationTimeoutMs,
    planHash: executionControllerPlanHash,
    sourceRevision: plan.config.build.sourceRevision,
  })

const pendingInferenceForAuthority = (context: Context.Context<RecoveryFirstRuntime>) =>
  Effect.gen(function* () {
    const work = Context.getOption(context, JevInferenceWorkStore)
    if (Option.isNone(work)) return []
    const authority = yield* Context.get(context, AuthorityGenerationStore).readAuthorityState.pipe(
      Effect.mapError((cause) =>
        operationalError({
          component: 'database',
          operation: 'jev-batch',
          message: 'inference authority read failed',
          cause,
        }),
      ),
    )
    return yield* work.value.pending(authority.generationHash)
  })

const executeNativeJevInference = (jobId: string, controller: JevInferenceController) =>
  executeJevInferenceWork(jobId, controller).pipe(
    Effect.mapError((cause) =>
      operationalError({
        component: 'strategy',
        operation: 'jev-batch',
        message: 'admitted inference failed',
        cause,
      }),
    ),
  )

export const makeNativeEntryInferenceRuntime = (
  runtime: Pick<
    ManagedRuntime.ManagedRuntime<
      Effect.Services<ReturnType<typeof executeNativeJevInference>> | PgClient.PgClient | JevInferenceDispatchListener,
      unknown
    >,
    'runPromise'
  >,
  account: Pick<JevInferenceController, 'accountId' | 'planHash'>,
): EntryInferenceRuntime => {
  const controller = ({ controllerKey, epoch }: Pick<JevInferenceController, 'controllerKey' | 'epoch'>) => ({
    ...account,
    controllerKey,
    epoch,
  })
  const run = <
    A,
    E,
    R extends
      | Effect.Services<ReturnType<typeof executeNativeJevInference>>
      | PgClient.PgClient
      | JevInferenceDispatchListener,
  >(
    effect: Effect.Effect<A, E, R>,
    signal: AbortSignal,
  ) => {
    const parent = currentOpenTelemetryParentSpan()
    return runtime.runPromise(parent === undefined ? effect : effect.pipe(Effect.withParentSpan(parent)), { signal })
  }
  return {
    executeInference: (command, signal) => run(executeNativeJevInference(command.jobId, controller(command)), signal),
    awaitDispatch: (scope, pending, signal) => run(awaitJevInferenceDispatch(controller(scope), pending), signal),
  }
}

export const makeNativeExitAdviceInferenceRuntime = (
  runtime: Pick<ManagedRuntime.ManagedRuntime<JevExitAdviceStore | JevClient, unknown>, 'runPromise'>,
  account: Pick<JevInferenceController, 'planHash'>,
): ExitAdviceInferenceRuntime => ({
  executeExitAdvice: (command, signal) => {
    const effect = executeJevExitAdviceInference(
      {
        schemaVersion: 'bayn.exit-advice-step-dispatch.v1',
        cycleId: command.cycleId,
        entryDecisionHash: command.entryDecisionHash,
        authorityGenerationHash: command.authorityGenerationHash,
        symbol: command.symbol,
        checkpointMinuteEndAt: command.checkpointMinuteEndAt,
        observedAt: command.observedAt,
        requestId: command.requestId,
        requestHash: command.requestHash,
        expiresAt: command.expiresAt,
        optionalCutoffAt: command.optionalCutoffAt,
        safetyDeadlineAt: command.safetyDeadlineAt,
        holdValidUntil: command.holdValidUntil,
        contextSnapshotId: command.contextSnapshotId,
        factsHash: command.factsHash,
        policyHash: command.policyHash,
        facts: command.facts,
      },
      {
        fence: {
          controllerKey: command.controllerKey,
          planHash: account.planHash,
          epoch: command.epoch,
        },
      },
    )
    const parent = currentOpenTelemetryParentSpan()
    return runtime.runPromise(parent === undefined ? effect : effect.pipe(Effect.withParentSpan(parent)), { signal })
  },
})

export const executionReceiptDelayMs = (completedAt: string, nextWakeAt?: string): number =>
  nextWakeAt === undefined ? 1 : Math.min(86_400_000, Math.max(1, Date.parse(nextWakeAt) - Date.parse(completedAt)))

export const bindRecoveryFirstCycleDriver = (
  driver: {
    readonly advance: Effect.Effect<
      RecoveryFirstCycleAdvance,
      CycleRunnerError | OperationalError,
      RecoveryFirstRuntime
    >
    readonly nextDelayMs: number
  },
  executionBuild: ExecutionBuild,
): Effect.Effect<BoundRecoveryFirstCycleDriver, never, RecoveryFirstRuntime> =>
  Effect.context<RecoveryFirstRuntime>().pipe(
    Effect.map((context) => ({
      advance: Effect.gen(function* () {
        const hashes = new Set<string>()
        let complete = true
        const alphaHashes = new Set<string>()
        let alphaComplete = true
        const observeAlpha = <A, E, R>(effect: Effect.Effect<A, E, R>, reference: () => string) =>
          effect.pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => {
                try {
                  if (Exit.isFailure(exit)) {
                    alphaComplete = false
                    return
                  }
                  const hash = reference()
                  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) {
                    alphaComplete = false
                    return
                  }
                  if (alphaHashes.has(hash)) return
                  if (alphaHashes.size === maximumRetainedAlphaObservationReferences) {
                    alphaComplete = false
                    return
                  }
                  alphaHashes.add(hash)
                } catch {
                  // Timing evidence must never change the source write or financial pass result.
                  alphaComplete = false
                }
              }),
            ),
          )
        const observe = <A, E, R>(effect: Effect.Effect<A, E, R>, reference: (value: A) => string | null) =>
          effect.pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => {
                try {
                  if (Exit.isFailure(exit)) {
                    complete = false
                    return
                  }
                  const hash = reference(exit.value)
                  if (hash === null) return
                  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) {
                    complete = false
                    return
                  }
                  if (hashes.has(hash)) return
                  if (hashes.size === maximumRetainedJevObservationReferences) {
                    complete = false
                    return
                  }
                  hashes.add(hash)
                } catch {
                  // Evidence collection must not change the store result or trading behavior.
                  complete = false
                }
              }),
            ),
          )
        let observedContext = context
        const observations = Context.getOption(context, CandidateObservationStore)
        if (Option.isSome(observations)) {
          const store = observations.value
          observedContext = Context.add(observedContext, CandidateObservationStore, {
            ...store,
            record: (observation, policy) =>
              isIntradayAlphaObservation(observation.payload)
                ? observeAlpha(store.record(observation, policy), () => observation.contentHash)
                : observe(store.record(observation, policy), () =>
                    observation.payload.schemaVersion === 'bayn.jev-observation.v1' ? observation.contentHash : null,
                  ),
            latestJevWindowEnd: (input) => observe(store.latestJevWindowEnd(input), () => null),
          })
        } else {
          complete = false
          alphaComplete = false
        }
        const batches = Context.getOption(context, JevBatchStore)
        if (Option.isSome(batches)) {
          const store = batches.value
          observedContext = Context.add(observedContext, JevBatchStore, {
            read: (batchId, options) =>
              observe(store.read(batchId, options), (batch) => (batch === null ? null : batch.plan.observationHash)),
            pending: (cycleId, generation) => observe(store.pending(cycleId, generation), () => null),
            begin: (batch, options) =>
              observe(
                Effect.gen(function* () {
                  const marketData = Context.getOption(context, IntradayMarketData)
                  if (Option.isNone(marketData))
                    return yield* operationalError({
                      component: 'market-data',
                      operation: 'jev-batch',
                      message: 'deferred inference requires the current market source verifier',
                    })
                  const sourceReference = yield* marketData.value.verifyReference(batch.source.verified.snapshot)
                  return yield* store.begin(batch, {
                    ...options,
                    deferProviderDispatch: true,
                    sourceReference,
                  })
                }),
                (batch) => batch.plan.observationHash,
              ),
            finish: (batchId, options) =>
              observe(store.finish(batchId, options), (batch) => batch.plan.observationHash),
            complete: (plan, observation, result, options) =>
              observe(store.complete(plan, observation, result, options), (batch) => batch.plan.observationHash),
          })
        } else complete = false
        const exitAdviceDispatches: ExitAdviceStepDispatch[] = []
        const exitAdviceRequestIds = new Set<string>()
        const exitAdviceDispatcher: ExitAdviceAsyncDispatchCollector = {
          canEnqueue: () => exitAdviceDispatches.length < maximumDispatchedExitAdvicePerTick,
          enqueue: (dispatch) => {
            if (exitAdviceRequestIds.has(dispatch.requestId)) return true
            if (exitAdviceDispatches.length >= maximumDispatchedExitAdvicePerTick) return false
            exitAdviceRequestIds.add(dispatch.requestId)
            exitAdviceDispatches.push(dispatch)
            return true
          },
        }
        observedContext = Context.add(observedContext, CurrentExitAdviceAsyncDispatcher, exitAdviceDispatcher)
        const advanced = yield* Effect.provideContext(driver.advance, observedContext)
        const pending = yield* pendingInferenceForAuthority(context)
        const expiry = pending.reduce<number | undefined>((earliest, job) => {
          const at = Date.parse(job.expiresAt)
          return earliest === undefined ? at : Math.min(earliest, at)
        }, undefined)
        const nextWakeAt =
          expiry === undefined
            ? advanced.nextWakeAt
            : utcInstantFromEpochMillis(
                Math.min(expiry, advanced.nextWakeAt === undefined ? expiry : Date.parse(advanced.nextWakeAt)),
              )
        return {
          ...advanced,
          ...(nextWakeAt === undefined ? {} : { nextWakeAt }),
          ...(exitAdviceDispatches.length === 0 ? {} : { exitAdviceDispatches }),
          observation: {
            ...advanced.observation,
            executionBuild,
            jevObservationReferences: { hashes: [...hashes].sort(), complete },
            alphaObservationReferences: { hashes: [...alphaHashes].sort(), complete: alphaComplete },
          },
        }
      }),
      get nextDelayMs() {
        return driver.nextDelayMs
      },
    })),
  )

const projectionFailure = (cause: unknown): TransientExecutionFailure =>
  new TransientExecutionFailure({
    operation: 'advance',
    message: 'execution controller status projection did not complete',
    cause,
  })

const controllerOutcome = (outcome: 'Blocked' | 'Completed' | 'Waiting'): ExecutionControllerOutcome => {
  switch (outcome) {
    case 'Completed':
      return ExecutionControllerOutcome.Completed
    case 'Blocked':
      return ExecutionControllerOutcome.Blocked
    case 'Waiting':
      return ExecutionControllerOutcome.Waiting
  }
}

const persistControllerStatus = (
  statusStore: ExecutionControllerStatusStoreShape,
  status: ExecutionControllerStatus,
): Effect.Effect<void, TransientExecutionFailure> =>
  statusStore.project(status).pipe(
    Effect.flatMap((projection) =>
      projection._tag === 'Stale'
        ? Effect.fail(projectionFailure('controller status rejected a stale execution projection'))
        : Effect.void,
    ),
    Effect.mapError(projectionFailure),
  )

const retainedProjectedCompletion = (
  controllerKey: string,
  state: ExecutionControllerState,
  stored: ExecutionControllerStatus | null,
): {
  readonly lastPass?: RetainedAutonomousCyclePassObservation
  readonly lastExitAdviceDispatches?: ExecutionControllerStatusWithCompletion['lastExitAdviceDispatches']
} => {
  const completion = state.lastCompletion
  if (
    completion === undefined ||
    stored === null ||
    !executionControllerStatusHasCompletion(stored) ||
    stored.controllerKey !== controllerKey ||
    stored.planHash !== state.planHash ||
    stored.epoch !== state.epoch ||
    stored.lastSequence !== completion.sequence ||
    stored.lastOutcome !== completion.outcome ||
    stored.lastReceiptHash !== completion.receiptHash ||
    stored.completedAt !== completion.completedAt
  ) {
    return {}
  }
  return {
    ...(stored.lastPass === undefined ? {} : { lastPass: stored.lastPass }),
    ...(stored.lastExitAdviceDispatches === undefined
      ? {}
      : { lastExitAdviceDispatches: stored.lastExitAdviceDispatches }),
  }
}

export const projectExecutionControllerState = (
  controllerKey: string,
  state: ExecutionControllerState,
  statusStore: ExecutionControllerStatusStoreShape,
): Effect.Effect<void, TransientExecutionFailure> =>
  statusStore.read(controllerKey).pipe(
    Effect.mapError(projectionFailure),
    Effect.flatMap((stored) => {
      const completion = state.lastCompletion
      const retained = retainedProjectedCompletion(controllerKey, state, stored)
      return persistControllerStatus(statusStore, {
        schemaVersion: 1,
        controllerKey,
        planHash: state.planHash,
        active: state.active,
        epoch: state.epoch,
        nextSequence: state.nextSequence,
        ...(completion === undefined
          ? {}
          : {
              lastSequence: completion.sequence,
              lastOutcome: completion.outcome,
              lastReceiptHash: completion.receiptHash,
              completedAt: completion.completedAt,
              ...(state.nextDueAt === undefined ? {} : { nextDueAt: state.nextDueAt }),
              ...(retained.lastPass === undefined ? {} : { lastPass: retained.lastPass }),
              ...(retained.lastExitAdviceDispatches === undefined
                ? {}
                : { lastExitAdviceDispatches: retained.lastExitAdviceDispatches }),
            }),
      })
    }),
  )

const replayProjectedAdvance = (
  command: AdvanceExecutionCommand,
  status: ExecutionControllerStatus | null,
  planHash: string,
): Result.Result<ExecutionAdvanceStepResult | null, TransientExecutionFailure> => {
  if (status === null || status.epoch < command.epoch) return Result.succeed(null)
  if (
    status.controllerKey !== command.controllerKey ||
    status.planHash !== planHash ||
    status.epoch !== command.epoch
  ) {
    return Result.fail(projectionFailure('controller status has already advanced beyond this execution command'))
  }
  if (status.nextSequence <= command.sequence) return Result.succeed(null)
  if (
    status.nextSequence !== command.sequence + 1 ||
    !executionControllerStatusHasCompletion(status) ||
    status.lastSequence !== command.sequence
  ) {
    return Result.fail(projectionFailure('controller status has already advanced beyond this execution command'))
  }
  return Result.mapError(
    decodeExecutionAdvanceStepResult({
      completedAt: status.completedAt,
      ...(status.lastPass === undefined
        ? {}
        : { observationSummary: summarizeExecutionAdvanceObservation(status.lastPass) }),
      ...(status.lastExitAdviceDispatches === undefined
        ? {}
        : { exitAdviceDispatches: status.lastExitAdviceDispatches }),
      outcome: {
        _tag: status.lastOutcome,
        receiptHash: status.lastReceiptHash,
        nextDelayMs: executionReceiptDelayMs(status.completedAt, status.nextDueAt),
        ...(status.nextDueAt !== undefined ? { nextWakeAt: status.nextDueAt } : {}),
      },
    }),
    projectionFailure,
  )
}

const readProjectedAdvance = (
  command: AdvanceExecutionCommand,
  statusStore: ExecutionControllerStatusStoreShape,
  planHash: string,
): Effect.Effect<ExecutionAdvanceStepResult | null, TransientExecutionFailure> =>
  (statusStore.readForAdvance !== undefined
    ? statusStore.readForAdvance(command.controllerKey, command.epoch, command.sequence)
    : statusStore.read(command.controllerKey)
  ).pipe(
    Effect.mapError(projectionFailure),
    Effect.flatMap((status) => Effect.fromResult(replayProjectedAdvance(command, status, planHash))),
  )

const recoverPersistedProjectionWinner = (
  command: AdvanceExecutionCommand,
  statusStore: ExecutionControllerStatusStoreShape,
  planHash: string,
  cause: ExecutionControllerStatusStoreError,
): Effect.Effect<ExecutionAdvanceStepResult, TransientExecutionFailure> => {
  if (cause.failure !== 'conflict' && cause.failure !== 'query') {
    return Effect.fail(projectionFailure(cause))
  }
  return readProjectedAdvance(command, statusStore, planHash).pipe(
    Effect.flatMap((replayed) =>
      replayed === null
        ? Effect.fail(projectionFailure(cause))
        : Effect.logWarning('Bayn execution replay adopted the persisted completion winner').pipe(
            Effect.annotateLogs({
              controllerKey: command.controllerKey,
              epoch: command.epoch,
              sequence: command.sequence,
              sourceRevision: command.sourceRevision,
              receiptHash: replayed.outcome.receiptHash,
            }),
            Effect.as(replayed),
          ),
    ),
  )
}

const advanceAndProject = (
  command: AdvanceExecutionCommand,
  driver: BoundRecoveryFirstCycleDriver,
  statusStore: ExecutionControllerStatusStoreShape,
  planHash: string,
): Effect.Effect<ExecutionAdvanceStepResult, TransientExecutionFailure> =>
  advanceExecutionOnce(command, driver).pipe(
    Effect.bindTo('outcome'),
    Effect.bind('completedAt', () => currentUtcInstant.pipe(Effect.mapError(projectionFailure))),
    Effect.let(
      'step',
      ({ completedAt, outcome }): ExecutionAdvanceStepResult => ({
        completedAt,
        observationSummary: summarizeExecutionAdvanceObservation(outcome.observation),
        ...(outcome.exitAdviceDispatches === undefined || outcome.exitAdviceDispatches.length === 0
          ? {}
          : { exitAdviceDispatches: outcome.exitAdviceDispatches }),
        outcome: {
          _tag: controllerOutcome(outcome._tag),
          receiptHash: outcome.receiptHash,
          nextDelayMs: executionReceiptDelayMs(completedAt, outcome.nextWakeAt),
          ...(outcome.nextWakeAt === undefined ? {} : { nextWakeAt: outcome.nextWakeAt }),
        },
      }),
    ),
    Effect.flatMap(({ completedAt, outcome, step }) =>
      statusStore
        .project({
          schemaVersion: 1,
          controllerKey: command.controllerKey,
          planHash,
          active: true,
          epoch: command.epoch,
          nextSequence: command.sequence + 1,
          lastSequence: command.sequence,
          lastOutcome: controllerOutcome(outcome._tag),
          lastReceiptHash: outcome.receiptHash,
          completedAt,
          ...(step.outcome.nextWakeAt === undefined ? {} : { nextDueAt: step.outcome.nextWakeAt }),
          lastPass: outcome.observation,
          ...(step.exitAdviceDispatches === undefined ? {} : { lastExitAdviceDispatches: step.exitAdviceDispatches }),
        })
        .pipe(
          Effect.flatMap((projection) =>
            projection._tag === 'Stale'
              ? Effect.fail(projectionFailure('controller status rejected a stale execution completion'))
              : Effect.succeed(step),
          ),
          Effect.catchTag('ExecutionControllerStatusStoreError', (cause) =>
            recoverPersistedProjectionWinner(command, statusStore, planHash, cause),
          ),
        ),
    ),
  )

export const executeNativeExecutionAdvance = (
  command: AdvanceExecutionCommand,
  driver: BoundRecoveryFirstCycleDriver,
  statusStore: ExecutionControllerStatusStoreShape,
  planHash: string,
): Effect.Effect<ExecutionAdvanceStepResult, TransientExecutionFailure> =>
  readProjectedAdvance(command, statusStore, planHash).pipe(
    Effect.flatMap((replayed) =>
      replayed === null ? advanceAndProject(command, driver, statusStore, planHash) : Effect.succeed(replayed),
    ),
  )

const logEffect = (
  level: Parameters<NativeExecutionRuntime['log']>[0],
  message: string,
  annotations: Readonly<Record<string, string | number | boolean>>,
): Effect.Effect<void> => {
  const log = level === 'info' ? Effect.logInfo : level === 'warning' ? Effect.logWarning : Effect.logError
  return log(message).pipe(
    Effect.annotateLogs({
      ...annotations,
      ...currentOpenTelemetryLogAnnotations(),
      service: 'bayn-execution-controller',
    }),
  )
}

export const makeExecutionCycleDriverLive = <E, R>(
  operationTimeoutMs: number,
  prepare: Effect.Effect<BoundRecoveryFirstCycleDriver, E, R>,
) =>
  Layer.effect(
    ExecutionCycleDriver,
    prepare.pipe(
      Effect.mapError((cause) => runtimeError('initialize', 'native execution runtime preparation failed', cause)),
      Effect.timeoutOrElse({
        duration: nativeExecutionRuntimeInitializationTimeoutMs(operationTimeoutMs),
        orElse: () => Effect.fail(runtimeError('initialize', 'native execution driver preparation timed out')),
      }),
    ),
  )

const executionCycleDriverLive = (plan: ApplicationPlan, inferenceContext: Context.Context<JevRuntimeServices>) =>
  makeExecutionCycleDriverLive(
    plan.config.operationTimeoutMs,
    makeExecutionCycleDriver(
      plan,
      nativeExecutionRuntimeInitializationTimeoutMs(plan.config.operationTimeoutMs),
      inferenceContext,
    ).pipe(
      Effect.flatMap(({ driver, context }) =>
        bindRecoveryFirstCycleDriver(driver, {
          sourceRevision: plan.config.build.sourceRevision,
          imageRepository: plan.config.build.imageRepository,
          imageDigest: plan.config.build.imageDigest,
        }).pipe(Effect.provideContext(context)),
      ),
    ),
  )

type NativeExecutionManagedServices = ExecutionCycleDriver | ExecutionControllerStatusStore

type NativeExecutionManagedRuntime<R, E> = ManagedRuntime.ManagedRuntime<R | NativeExecutionManagedServices, E>
type NativeExecutionProjectionRuntime<R, E> = ManagedRuntime.ManagedRuntime<R | ExecutionControllerStatusStore, E>

const runManagedNativeExecutionAdvance = <R, E>(
  executionRunner: NativeExecutionManagedRuntime<R, E>,
  command: AdvanceExecutionCommand,
  signal: AbortSignal,
  planHash: string,
  parent: Tracer.ExternalSpan | undefined,
): Promise<ExecutionAdvanceStepResult> => {
  const advance = Effect.all({
    driver: ExecutionCycleDriver,
    statusStore: ExecutionControllerStatusStore,
  }).pipe(
    Effect.flatMap(({ driver, statusStore }) => executeNativeExecutionAdvance(command, driver, statusStore, planHash)),
  )
  return executionRunner.runPromise(parent === undefined ? advance : advance.pipe(Effect.withParentSpan(parent)), {
    signal,
  })
}

const runManagedControllerStateProjection = <R, E>(
  projectionRunner: NativeExecutionProjectionRuntime<R, E>,
  controllerKey: string,
  state: ExecutionControllerState,
  signal: AbortSignal,
): Promise<void> =>
  projectionRunner.runPromise(
    ExecutionControllerStatusStore.pipe(
      Effect.flatMap((statusStore) => projectExecutionControllerState(controllerKey, state, statusStore)),
    ),
    { signal },
  )

const ownManagedRuntime = <R, E>(
  managed: ManagedRuntime.ManagedRuntime<R, E>,
): Effect.Effect<ManagedRuntime.ManagedRuntime<R, E>, never, Scope.Scope> =>
  Effect.acquireRelease(Effect.succeed(managed), (runtime) => runtime.disposeEffect)

export const initializeNativeExecutionProjectionRuntime = <R, E>(
  projectionRunner: NativeExecutionProjectionRuntime<R, E>,
): Effect.Effect<void, NativeExecutionRuntimeError> =>
  Effect.promise((signal) =>
    projectionRunner.runPromiseExit(ExecutionControllerStatusStore.pipe(Effect.asVoid), { signal }),
  ).pipe(
    Effect.flatMap((exit) =>
      Exit.isSuccess(exit)
        ? Effect.void
        : Effect.failCause(
            Cause.map(exit.cause, (cause) =>
              runtimeError('initialize', 'native execution controller persistence bootstrap failed', cause),
            ),
          ),
    ),
  )

const isAbortCancellation = (cause: unknown, signal: AbortSignal): boolean =>
  signal.aborted ||
  (cause instanceof Error && cause.name === 'AbortError') ||
  (typeof DOMException !== 'undefined' && cause instanceof DOMException && cause.name === 'AbortError')

export const makeRecoveringManagedNativeExecutionRuntimeAdapter = <R, E, ProjectionR, ProjectionE>(
  executionRuntimes: ScopedRef.ScopedRef<NativeExecutionManagedRuntime<R, E>>,
  executionResources: Layer.Layer<R | NativeExecutionManagedServices, E>,
  projectionRunner: NativeExecutionProjectionRuntime<ProjectionR, ProjectionE>,
  hostRunner: ExecutionEffectRunner,
  planHash: string,
  prepareActivation: NativeExecutionRuntime['prepareActivation'],
): NativeExecutionRuntime => {
  const replacementPermit = Semaphore.makeUnsafe(1)
  const replaceFailedRuntime = (failedRunner: NativeExecutionManagedRuntime<R, E>, cause: unknown): Promise<never> =>
    hostRunner
      .runPromise(
        replacementPermit
          .withPermit(
            Effect.gen(function* () {
              const current = yield* ScopedRef.get(executionRuntimes)
              if (current !== failedRunner) return
              yield* ScopedRef.set(executionRuntimes, ownManagedRuntime(ManagedRuntime.make(executionResources)))
            }),
          )
          .pipe(Effect.uninterruptible),
      )
      .then(() => {
        throw cause
      })

  return {
    prepareActivation,
    advance: (command, signal) => {
      if (signal.aborted) {
        return Promise.reject(
          signal.reason ?? new DOMException('The native execution advance was aborted.', 'AbortError'),
        )
      }
      const parent = currentOpenTelemetryParentSpan()
      const executionRunner = ScopedRef.getUnsafe(executionRuntimes)
      return executionRunner
        .runPromiseExit(Effect.void, { signal })
        .then(
          (exit) => {
            if (Exit.isSuccess(exit)) return
            const cause = Cause.squash(exit.cause)
            if (Cause.hasInterruptsOnly(exit.cause) || isAbortCancellation(cause, signal)) {
              return Promise.reject(cause)
            }
            return replaceFailedRuntime(executionRunner, cause)
          },
          (cause: unknown) =>
            isAbortCancellation(cause, signal) ? Promise.reject(cause) : replaceFailedRuntime(executionRunner, cause),
        )
        .then(() =>
          runManagedNativeExecutionAdvance(executionRunner, command, signal, planHash, parent).catch((cause: unknown) =>
            !isAbortCancellation(cause, signal) &&
            cause instanceof NativeExecutionRuntimeError &&
            cause.operation === 'initialize'
              ? replaceFailedRuntime(executionRunner, cause)
              : Promise.reject(cause),
          ),
        )
    },
    log: (level, message, annotations) => hostRunner.runPromise(logEffect(level, message, annotations)),
    projectState: (controllerKey, state, signal) =>
      runManagedControllerStateProjection(projectionRunner, controllerKey, state, signal),
  }
}

export const prewarmNativeMarketProjection = <E, R>(projection: Layer.Layer<KafkaMarketProjection, E, R>) =>
  Layer.build(projection).pipe(
    Effect.map((context) => {
      const market = Context.get(context, KafkaMarketProjection)
      return { market, layer: Layer.succeed(KafkaMarketProjection, market) }
    }),
    Effect.mapError((cause) => runtimeError('initialize', 'read-only market projection prewarm failed', cause)),
  )

export const awaitNativeMarketProjectionReady = (projection: typeof KafkaMarketProjection.Service) =>
  Effect.gen(function* () {
    while (true) {
      const status = yield* projection.status
      const now = yield* Clock.currentTimeMillis
      const readiness = kafkaHandoffReadiness(status, now)
      if (readiness === KafkaHandoffReadiness.Ready) return
      if (readiness !== KafkaHandoffReadiness.Waiting)
        return yield* runtimeError(
          'initialize',
          'successor market history is unavailable; predecessor was not deactivated',
          {
            readiness,
            ...status,
          },
        )
      yield* Effect.sleep(
        status.bootstrapDeadlineAtMs === null
          ? 1000
          : Math.max(1, Math.min(1000, status.bootstrapDeadlineAtMs - now + 1)),
      )
    }
  })

export const acquireNativeExecutionRuntime = (
  plan: ApplicationPlan,
  allowAccountHandoff = true,
): Effect.Effect<NativeExecutionRuntimeResource, NativeExecutionRuntimeError, Scope.Scope> =>
  Effect.gen(function* () {
    const config = yield* Effect.fromResult(executionControllerConfig(plan))
    const telemetry = Layer.mergeAll(
      Layer.succeed(Metric.CurrentMetricAttributes, yield* Metric.CurrentMetricAttributes),
      Layer.succeed(Metric.MetricRegistry, yield* Metric.MetricRegistry),
      Layer.succeed(Logger.CurrentLoggers, yield* Logger.CurrentLoggers),
      Layer.succeed(Tracer.Tracer, yield* Tracer.Tracer),
      Layer.succeed(Clock.Clock, yield* Clock.Clock),
    )
    const { layer: prewarmedProjection, market } = yield* prewarmNativeMarketProjection(
      WorkerMarketProjectionLive(plan),
    )
    const projectionManaged = yield* ownManagedRuntime(
      ManagedRuntime.make(ExecutionControllerStatusResourceLive(plan.config).pipe(Layer.provideMerge(telemetry))),
    )
    yield* initializeNativeExecutionProjectionRuntime(projectionManaged)

    const inferenceContext = yield* Layer.build(JevRuntimeResourcesLive(plan)).pipe(
      Effect.mapError((cause) => runtimeError('initialize', 'native inference resource preparation failed', cause)),
    )
    const inferenceManaged = yield* ownManagedRuntime(
      ManagedRuntime.make(Layer.succeedContext(inferenceContext).pipe(Layer.provideMerge(telemetry))),
    )
    const featureFlagsLayer = Layer.succeed(
      BaynFeatureFlagsService,
      Context.get(inferenceContext, BaynFeatureFlagsService),
    )
    const sharedResources = Layer.merge(
      AutonomousWorkerApplicationResourcesLive(plan, prewarmedProjection, featureFlagsLayer),
      ExecutionControllerStatusResourceLive(plan.config),
    ).pipe(Layer.provideMerge(telemetry))
    const executionResources = Layer.merge(
      sharedResources,
      executionCycleDriverLive(plan, inferenceContext).pipe(Layer.provide(sharedResources)),
    )
    // Kafka is independently supervised in the server scope; bootstrap readiness still gates signal reads.
    // Bootstrap publishes the independent broker observation before activating this lazy execution driver.
    // Endpoint registration itself neither acquires trading state nor grants execution authority.
    const managed = yield* ScopedRef.fromAcquire(ownManagedRuntime(ManagedRuntime.make(executionResources)))

    const runtime = makeRecoveringManagedNativeExecutionRuntimeAdapter(
      managed,
      executionResources,
      projectionManaged,
      inferenceManaged,
      config.planHash,
      (signal) =>
        projectionManaged.runPromise(
          awaitNativeMarketProjectionReady(market).pipe(
            Effect.andThen(nativeActivationPreflight(plan, allowAccountHandoff)),
          ),
          { signal },
        ),
    )
    const identity = plan.config.alpaca.identity
    return {
      config,
      runtime: {
        ...runtime,
        brokerAccount: {
          bind: (signal) =>
            projectionManaged.runPromise(
              selectConfiguredBrokerAccount(identity, plan.config.reconciliationStaleThresholdMs, allowAccountHandoff),
              { signal },
            ),
          previousController: (signal) =>
            allowAccountHandoff
              ? projectionManaged.runPromise(
                  PgClient.PgClient.pipe(Effect.flatMap((sql) => previousConfiguredController(sql, identity))),
                  { signal },
                )
              : Promise.resolve(null),
        },
      },
      inferenceRuntime: makeNativeEntryInferenceRuntime(inferenceManaged, {
        accountId: plan.config.alpaca.expectedAccountId,
        planHash: config.planHash,
      }),
      exitAdviceInferenceRuntime: makeNativeExitAdviceInferenceRuntime(inferenceManaged, {
        planHash: config.planHash,
      }),
      readMarketReadiness: () => projectionManaged.runPromise(market.status.pipe(Effect.map((status) => status.ready))),
      startMarketWakeups: market.startWakeups,
    }
  })
