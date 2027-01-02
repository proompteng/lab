import { describe, expect, test } from 'bun:test'
import { context, propagation, trace, TraceFlags } from '@opentelemetry/api'
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node'
import {
  Cause,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  ManagedRuntime,
  Option,
  Redacted,
  Result,
  ScopedRef,
  type Scope,
} from 'effect'
import { TestClock } from 'effect/testing'
import { PgClient } from '@effect/sql-pg'
import { nativeActivationPreflight, NativeActivationPreflightError } from './native-activation-preflight'

import type { ApplicationPlan } from '../app'
import type { NativeExecutionRuntime } from '../restate/restate-execution-controller'
import { config, fixtureRuntime, readyState } from '../testing/runtime-fixtures'
import { Logger } from 'effect'
import { InvocationIdParser, type ObjectContext, type ObjectSharedContext } from '@restatedev/restate-sdk'
import { readinessResponseDecision } from '../http'
import { deriveHealthTransition } from '../health/decisions'
import type { ExecutionControllerHealth } from '../execution/controller-health'
import {
  decodeExecutionControllerTick,
  executionAdvanceObservationSummarySchemaVersion,
  type ExecutionControllerState,
  type ExecutionControllerTick,
} from '../execution/controller'
import {
  executionActivationAuthorizationHash,
  makeBaynExecutionController,
} from '../restate/restate-execution-controller'
import { alpacaSandboxBaseUrl } from '../broker/connection'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import {
  ExecutionControllerOutcome,
  ExecutionControllerStatusStore,
  executionControllerStatusHasCompletion,
  type ExecutionControllerStatus,
  type ExecutionControllerStatusWithCompletion,
  type ExecutionControllerStatusProjection,
  ExecutionControllerStatusStoreError,
  type ExecutionControllerStatusStoreShape,
} from '../execution/controller-status'
import { TransientExecutionFailure, type AdvanceExecutionCommand } from '../execution/advance'
import { BrokerAccess, CapitalAuthorityKind } from '../execution/authority'
import type { RecoveryFirstRuntime } from '../observe-composition/model'
import type { CycleRunnerError } from '../cycle/runner/model'
import { CandidateObservationStore, type CandidateObservation } from '../observe-composition/candidate-observation'
import { JevBatchStore, type JevBatchEvidence } from '../jev/batch-evaluation'
import {
  buildJevExitAdviceRequest,
  computeJevExitAdviceSnapshotId,
  jevExitAdvicePolicyHash,
  makeJevExitAdviceEvaluationRequest,
  prepareJevExitAdviceQuote,
  type ExitAdviceStepDispatch,
} from '../jev/exit-advice'
import { JevInferenceWorkStore, type JevInferenceJob } from '../jev/inference-work'
import { nativeJevFixture } from '../jev/native.test-support'
import { JevPurpose } from '../jev/portfolio'
import { candidateJevProtocolV60OrderFlowDocument, decodeJevProtocol } from '../jev/protocol'
import { canonicalHashV1Result } from '../hash'
import type { IntradayBar, IntradayQuote } from '../market-data/intraday/model'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { isShortExitPlan } from '../strategy/funded-exit-plan'
import { AuthorityGenerationStore } from '../db/execution-store/contract'
import { Authority, KillState } from '../execution/contracts'
import { operationalError, type OperationalError } from '../errors'
import { runInferenceExpensePass } from '../inference-expense-runtime'
import { makeRebindingCycleDriver } from './generation-cycle'
import { makeRepeatedMomentumPolicy } from '../strategy/repeated-momentum/policy'
import { completeExecutionControllerTick } from '../execution/controller'
import { executionControllerPlanHash } from '../execution/controller-plan'
import {
  bindRecoveryFirstCycleDriver,
  executeNativeExecutionAdvance,
  executionControllerConfig,
  initializeNativeExecutionProjectionRuntime,
  makeExecutionCycleDriverLive,
  makeRecoveringManagedNativeExecutionRuntimeAdapter,
  NativeExecutionRuntimeError,
  nativeExecutionRuntimeInitializationTimeoutMs,
  projectExecutionControllerState,
  ExecutionCycleDriver,
  type BoundRecoveryFirstCycleDriver,
} from './native-execution-runtime'

const executionBuild = {
  sourceRevision: 'a'.repeat(40),
  imageRepository: 'registry.example.test/lab/bayn',
  imageDigest: `sha256:${'1'.repeat(64)}`,
}

const hash = (character: string): string => character.repeat(64)
const sourceRevision = 'a'.repeat(40)
const completedAt = '2026-08-13T18:00:00.000Z'
const controllerPlanHash = hash('9')

const makeStepDispatchFixture = (minuteOffset = 0): ExitAdviceStepDispatch => {
  const v60 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60OrderFlowDocument))
  const fillAt = '2026-09-04T14:31:00.000Z'
  const checkpointMs = Date.parse('2026-09-04T14:47:00.000Z') + minuteOffset * 60_000
  const checkpointMinuteEndAt = new Date(checkpointMs).toISOString()
  const observedAt = new Date(checkpointMs + 10_000).toISOString()
  const expiresAt = new Date(checkpointMs + 20_000).toISOString()
  const exitAt = '2026-09-04T17:00:00.000Z'
  const native = nativeJevFixture(JevPurpose.Manage, fillAt, 'account', candidateJevProtocolV60OrderFlowDocument)
  if (native.portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
  const symbol = native.portfolio.entryFills[0]!.symbol
  const exitPlan = native.portfolio.exitPolicy.plans[symbol]!
  const short = isShortExitPlan(exitPlan)
  const entryPrice =
    Number(native.portfolio.brokerState.positions.find((p) => p.symbol === symbol)!.averageEntryPriceMicros) / 1_000_000
  const closes = Array.from({ length: 16 + minuteOffset }, (_, i) =>
    short ? entryPrice * (1 + i * 0.0003) : entryPrice * (1 - i * 0.0003),
  )
  const bars: IntradayBar[] = closes.map((close, idx) => {
    const open = idx === 0 ? close : closes[idx - 1]!
    const high = Math.max(open, close) + 0.05
    const low = Math.min(open, close) - 0.05
    const eventAt = new Date(Date.parse(fillAt) + idx * 60_000).toISOString()
    return {
      provider: 'alpaca',
      universeId: 'test',
      universeSymbolHash: '0'.repeat(64),
      feed: 'iex',
      marketSession: 'regular',
      delayClass: 'real_time_exchange_only',
      symbol,
      eventAt,
      ingestedAt: new Date(Date.parse(fillAt) + (idx + 1) * 60_000).toISOString(),
      sourceTopic: 'bars',
      sourcePartition: 0,
      sourceOffset: String(idx + 1),
      schemaVersion: 1,
      channel: 'bars',
      final: true,
      open,
      high,
      low,
      close,
      volume: 1000,
      vwap: (high + low + close) / 3,
      tradeCount: '10',
    }
  })
  const lastClose = closes.at(-1)!
  const quote: IntradayQuote = {
    provider: 'alpaca',
    universeId: 'test',
    universeSymbolHash: '0'.repeat(64),
    feed: 'iex',
    marketSession: 'regular',
    delayClass: 'real_time_exchange_only',
    symbol,
    eventAt: observedAt,
    ingestedAt: observedAt,
    sourceTopic: 'quotes',
    sourcePartition: 0,
    sourceOffset: '1',
    schemaVersion: 1,
    bidPrice: lastClose - 0.01,
    bidSize: 500,
    askPrice: lastClose + 0.01,
    askSize: 500,
  }
  const contextSnapshotId = '9'.repeat(64)
  const contextSnapshot = {
    bars,
    quotes: [quote],
    trades: [],
    latestQuotes: { [symbol]: quote },
    manifest: { rangeEndAt: checkpointMinuteEndAt, snapshotId: contextSnapshotId },
  } as unknown as StrategyMarketSnapshot
  const facts = Result.getOrThrow(
    prepareJevExitAdviceQuote({
      portfolio: native.portfolio,
      exitPlan,
      protocol: v60,
      symbol,
      observedAt,
      exitAt,
      quote,
    }),
  ).withMarketContext(contextSnapshot)
  const built = Result.getOrThrow(buildJevExitAdviceRequest(facts))
  const factsHash = Result.getOrThrow(canonicalHashV1Result(facts))
  const cycleId = '1'.repeat(64)
  const authorityGenerationHash = '2'.repeat(64)
  const snapshotId = Result.getOrThrow(
    computeJevExitAdviceSnapshotId({
      cycleId,
      entryDecisionHash: native.portfolio.entryDecisionHash,
      symbol,
      checkpointMinuteEndAt,
      contextSnapshotId,
      factsHash,
    }),
  )
  const evaluation = Result.getOrThrow(
    makeJevExitAdviceEvaluationRequest({
      cycleId,
      authorityGenerationHash,
      snapshotId,
      symbol,
      observedAt,
      expiresAt,
      requestHash: built.requestHash,
      request: built.request,
    }),
  )
  return {
    schemaVersion: 'bayn.exit-advice-step-dispatch.v1',
    cycleId,
    entryDecisionHash: native.portfolio.entryDecisionHash,
    authorityGenerationHash,
    symbol,
    checkpointMinuteEndAt,
    observedAt,
    requestId: evaluation.requestId,
    requestHash: evaluation.requestHash,
    expiresAt: evaluation.expiresAt,
    optionalCutoffAt: expiresAt,
    safetyDeadlineAt: '2026-09-04T16:59:00.000Z',
    holdValidUntil: '2026-09-04T14:55:00.000Z',
    contextSnapshotId,
    factsHash,
    policyHash: jevExitAdvicePolicyHash,
    facts,
  }
}

type PlanOverrides = {
  readonly brokerAccess?: 'mutation' | 'read-only'
  readonly capitalAuthorityKind?: 'granted-capital' | 'none'
  readonly imageDigest?: string
  readonly reconciliationStaleThresholdMs?: number
  readonly persistedGrantHash?: string
  readonly tigerBeetleClusterId?: bigint
  readonly tigerBeetleLedger?: number
}

const brokerAccountId = '123e4567-e89b-42d3-a456-426614174000'
const brokerIdentity = Result.getOrThrow(
  makeBrokerIdentity({
    schemaVersion: 'bayn.broker-identity.v2',
    provider: BrokerProvider.Alpaca,
    environment: BrokerEnvironment.Sandbox,
    accountId: brokerAccountId,
  }),
)

const command: AdvanceExecutionCommand = {
  controllerKey: brokerIdentity.identityHash,
  epoch: 4,
  sequence: 7,
  issuedAt: completedAt,
  sourceRevision,
}

const windowClosedObservation = {
  result: 'SUCCESS' as const,
  observedAt: completedAt,
  outcome: 'WINDOW_CLOSED' as const,
}

const driver = {
  timeoutMs: 30_000,
  onTimeout: (error: CycleRunnerError) => Effect.fail(error),
  advance: Effect.succeed({ observation: windowClosedObservation }),
  nextDelayMs: 30_000,
}

const controllerState = (overrides: Partial<ExecutionControllerState> = {}): ExecutionControllerState => ({
  schemaVersion: 1,
  active: true,
  epoch: command.epoch,
  planHash: controllerPlanHash,
  sourceRevision,
  initialSequence: command.sequence,
  nextSequence: command.sequence,
  ...overrides,
})

const status = (
  overrides: Partial<ExecutionControllerStatusWithCompletion> = {},
): ExecutionControllerStatusWithCompletion => ({
  schemaVersion: 1,
  controllerKey: command.controllerKey,
  planHash: controllerPlanHash,
  active: true,
  epoch: command.epoch,
  nextSequence: command.sequence + 1,
  lastSequence: command.sequence,
  lastOutcome: ExecutionControllerOutcome.Blocked,
  lastReceiptHash: hash('2'),
  completedAt,
  nextDueAt: '2026-08-13T18:00:30.000Z',
  ...overrides,
})

const statusStore = (
  project: (candidate: ExecutionControllerStatus) => ExecutionControllerStatusProjection,
): ExecutionControllerStatusStoreShape => ({
  project: (candidate) => Effect.succeed(project(candidate)),
  read: () => Effect.succeed(null),
})

const completionFrom = ({
  lastSequence,
  lastOutcome,
  lastReceiptHash,
  completedAt,
}: ExecutionControllerStatusWithCompletion): NonNullable<ExecutionControllerState['lastCompletion']> => ({
  sequence: lastSequence,
  outcome: lastOutcome,
  receiptHash: lastReceiptHash,
  completedAt,
})

const captureProjection = (
  retained: ExecutionControllerStatus | null = null,
  tag: 'Applied' | 'Replayed' = 'Applied',
) => {
  let projected: ExecutionControllerStatus | undefined
  const store: ExecutionControllerStatusStoreShape = {
    read: () => Effect.succeed(retained),
    project: (candidate) =>
      Effect.sync(() => {
        projected = candidate
        return { _tag: tag, status: candidate }
      }),
  }
  return { store, projected: () => projected }
}

const appliedStatusLayer = Layer.succeed(
  ExecutionControllerStatusStore,
  statusStore((candidate) => ({ _tag: 'Applied', status: candidate })),
)

const managedInScope = <R, E>(layer: Layer.Layer<R, E>) =>
  Effect.acquireRelease(
    Effect.sync(() => ManagedRuntime.make(layer)),
    (runtime) => runtime.disposeEffect,
  )

const pendingJob = (expiresAt: string): JevInferenceJob => ({
  schemaVersion: 'bayn.jev-inference-job.v1',
  jobId: hash('1'),
  batchId: hash('1'),
  cycleId: hash('2'),
  authorityGenerationHash: hash('4'),
  expiresAt,
  status: 'Prepared',
})

const bindPendingDriver = (
  source: Parameters<typeof bindRecoveryFirstCycleDriver>[0],
  pending: Effect.Effect<readonly JevInferenceJob[], OperationalError>,
) => {
  const forbidden = () => Effect.die('financial advance must not dispatch or settle provider work')
  const captured = Context.make(AuthorityGenerationStore, {
    readAuthorityState: Effect.succeed({
      schemaVersion: 'bayn.paper-authority.v1' as const,
      generationHash: hash('4'),
      maximum: Authority.Execution,
      effective: Authority.Execution,
      kill: KillState.Clear,
      version: 1,
      updatedAt: completedAt,
    }),
    ensureAuthorityGeneration: forbidden,
    readOrInitializeObserveAuthority: forbidden,
    readResearchAuthorityGeneration: forbidden,
    readAuthorityGenerationLineage: forbidden,
  }).pipe(
    Context.add(JevInferenceWorkStore, {
      pending: (generation) => {
        expect(generation).toBe(hash('4'))
        return pending
      },
      settleExpired: forbidden,
      resume: forbidden,
      read: forbidden,
      claim: forbidden,
    }),
  ) as Context.Context<RecoveryFirstRuntime>
  return bindRecoveryFirstCycleDriver(source, executionBuild).pipe(Effect.provideContext(captured))
}

const withExecutionRuntime = (
  prepare: Effect.Effect<BoundRecoveryFirstCycleDriver, never, Scope.Scope>,
  use: (runtime: NativeExecutionRuntime) => Promise<void>,
): Promise<void> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resources = Layer.merge(Layer.effect(ExecutionCycleDriver, prepare), appliedStatusLayer)
        const managed = yield* ScopedRef.fromAcquire(managedInScope(resources))
        const runtime = makeRecoveringManagedNativeExecutionRuntimeAdapter(
          managed,
          resources,
          ScopedRef.getUnsafe(managed),
          { runPromise: Effect.runPromise },
          controllerPlanHash,
          () => Promise.resolve(),
        )
        yield* Effect.promise(() => use(runtime))
      }),
    ),
  )

const plan = (overrides: PlanOverrides = {}): ApplicationPlan => {
  const readOnly = overrides.brokerAccess === 'read-only' || overrides.capitalAuthorityKind === 'none'
  return {
    _tag: 'AutonomousService',
    config: {
      ...config,
      runtimeMode: 'AutonomousService',
      alpaca: {
        provider: BrokerProvider.Alpaca,
        environment: BrokerEnvironment.Sandbox,
        identity: brokerIdentity,
        baseUrl: alpacaSandboxBaseUrl,
        expectedAccountId: brokerAccountId,
        authorityGenerationHash: hash('4'),
        key: Redacted.make('test-key'),
        secret: Redacted.make('test-secret'),
        proxyUrl: 'http://proxy.test:3128',
        operationTimeoutMs: config.operationTimeoutMs,
        retryAttempts: 0,
        reconciliationIntervalMs: 30_000,
      },
      build: {
        ...config.build,
        sourceRevision,
        imageDigest: overrides.imageDigest ?? `sha256:${hash('3')}`,
      },
      execution: readOnly
        ? {
            brokerIdentity,
            brokerAccess: BrokerAccess.ReadOnly,
            capitalAuthority: { _tag: CapitalAuthorityKind.None },
          }
        : {
            brokerIdentity,
            brokerAccess: BrokerAccess.Mutation,
            capitalAuthority: {
              _tag: CapitalAuthorityKind.Granted,
              authorityGenerationHash: hash('4'),
              persistedGrantHash: overrides.persistedGrantHash ?? hash('c'),
            },
          },
      tigerBeetle: {
        clusterId: overrides.tigerBeetleClusterId ?? 2_001n,
        replicaAddresses: ['127.0.0.1:3000'],
        ledger: overrides.tigerBeetleLedger ?? 7_001,
      },
      capitalActivationRequestJson: '{"schemaVersion":"test"}',
      reconciliationStaleThresholdMs: overrides.reconciliationStaleThresholdMs ?? config.reconciliationStaleThresholdMs,
      operationTimeoutMs: 30_000,
    },
    strategy: fixtureRuntime,
    parameterHash: fixtureRuntime.provenance.strategy.parameterHash,
    strategyProtocolHash: hash('7'),
  }
}

describe('native execution runtime', () => {
  test.each([
    { protectionAt: undefined, expiresAt: '2026-08-13T18:00:07.000Z', dueAt: '2026-08-13T18:00:07.000Z' },
    {
      protectionAt: '2026-08-13T18:00:05.000Z',
      expiresAt: '2026-08-13T18:00:20.000Z',
      dueAt: '2026-08-13T18:00:05.000Z',
    },
    {
      protectionAt: '2026-08-13T18:00:30.000Z',
      expiresAt: '2026-08-13T18:00:07.000Z',
      dueAt: '2026-08-13T18:00:07.000Z',
    },
  ])(
    'one pending query preserves the original expiry and protection timer: $dueAt',
    async ({ protectionAt, expiresAt, dueAt }) => {
      let reads = 0
      let advances = 0
      let projected: ExecutionControllerStatus | undefined
      const job = pendingJob(expiresAt)
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(completedAt))
          const bound = yield* bindPendingDriver(
            {
              nextDelayMs: 30_000,
              advance: Effect.sync(() => {
                advances++
                return {
                  observation: windowClosedObservation,
                  ...(protectionAt === undefined ? {} : { nextWakeAt: protectionAt }),
                }
              }),
            },
            Effect.suspend(() =>
              ++reads === 1 ? Effect.succeed([job]) : Effect.die('fresh completion repeated its pending query'),
            ),
          )
          return yield* executeNativeExecutionAdvance(
            command,
            bound,
            statusStore((candidate) => {
              projected = candidate
              return { _tag: 'Applied', status: candidate }
            }),
            controllerPlanHash,
          )
        }).pipe(Effect.provide(TestClock.layer())),
      )
      expect(reads).toBe(1)
      expect(advances).toBe(1)
      expect(result.outcome.nextWakeAt).toBe(dueAt)
      expect(projected).toMatchObject({ nextDueAt: dueAt })
    },
  )

  test('pending lookup failure cannot publish a successful financial completion', async () => {
    let projects = 0
    const failure = operationalError({ component: 'database', operation: 'jev-batch', message: 'pending query failed' })
    const bound = await Effect.runPromise(bindPendingDriver(driver, Effect.fail(failure)))
    const result = await Effect.runPromise(
      executeNativeExecutionAdvance(
        command,
        bound,
        statusStore((candidate) => {
          projects++
          return { _tag: 'Applied', status: candidate }
        }),
        controllerPlanHash,
      ).pipe(Effect.result),
    )
    expect(projects).toBe(0)
    expect(result).toMatchObject({ _tag: 'Failure', failure: { _tag: 'TransientExecutionFailure', cause: failure } })
  })

  test.each(['pending lookup', 'completion projection'] as const)(
    'accepted work exposes 120 %s failures, then recovers to genuinely idle health',
    async (fault) => {
      let now = Date.parse(completedAt)
      let invocation = 0
      let projects = 0
      let projectionAttempts = 0
      let pendingReads = 0
      let healthy = false
      const { nextDueAt: _, ...priorStatus } = status({
        lastSequence: command.sequence - 1,
        nextSequence: command.sequence,
      })
      let projected: ExecutionControllerStatus = priorStatus
      let state: ExecutionControllerState = {
        schemaVersion: 1,
        active: true,
        epoch: command.epoch,
        planHash: controllerPlanHash,
        sourceRevision,
        initialSequence: 0,
        nextSequence: command.sequence,
        lastCompletion: {
          sequence: command.sequence - 1,
          outcome: ExecutionControllerOutcome.Blocked,
          receiptHash: hash('2'),
          completedAt,
        },
      }
      const failure = operationalError({
        component: 'database',
        operation: 'jev-batch',
        message: 'pending query failed',
      })
      const bound = await Effect.runPromise(
        bindPendingDriver(
          driver,
          Effect.suspend(() => {
            pendingReads++
            return healthy || fault === 'completion projection' ? Effect.succeed([]) : Effect.fail(failure)
          }),
        ),
      )
      const store: ExecutionControllerStatusStoreShape = {
        read: () => Effect.succeed(projected),
        project: (candidate) =>
          Effect.suspend(() => {
            projectionAttempts++
            if (!healthy && fault === 'completion projection')
              return Effect.fail(
                new ExecutionControllerStatusStoreError({
                  operation: 'project',
                  failure: 'query',
                  message: 'completion write failed',
                }),
              )
            projects++
            projected = candidate
            return Effect.succeed({ _tag: 'Applied' as const, status: candidate })
          }),
      }
      const controller = makeBaynExecutionController(
        {
          controllerKey: command.controllerKey,
          operationTimeoutMs: 30_000,
          planHash: controllerPlanHash,
          sourceRevision,
          activationAuthorizationHash: Result.getOrThrow(
            executionActivationAuthorizationHash(Buffer.alloc(32, 7).toString('base64url')),
          ),
        },
        {
          prepareActivation: async () => undefined,
          projectState: async () => undefined,
          log: async () => undefined,
          advance: (advanceCommand, signal) =>
            Effect.runPromise(
              Effect.gen(function* () {
                yield* TestClock.setTime(now)
                return yield* executeNativeExecutionAdvance(advanceCommand, bound, store, controllerPlanHash)
              }).pipe(Effect.provide(TestClock.layer()), Effect.provide(Logger.layer([]))),
              { signal },
            ),
        },
        undefined,
        { currentTimeMillisUnsafe: () => now },
      )
      type ControllerContext = ObjectContext<{ readonly controller: ExecutionControllerState }>
      const object = (
        controller as unknown as {
          readonly object: {
            readonly wake: (ctx: ControllerContext, candidate: unknown) => Promise<void>
            readonly tick: (ctx: ControllerContext, candidate: unknown) => Promise<void>
            readonly health: (ctx: ObjectSharedContext, candidate: unknown) => Promise<ExecutionControllerHealth | null>
          }
        }
      ).object
      const queued: Array<{ readonly parameter: ExecutionControllerTick; readonly delay: number }> = []
      const privateState = new Map<string, unknown>()
      const context = {
        key: command.controllerKey,
        get: async (key: string) => (key === 'controller' ? state : (privateState.get(key) ?? null)),
        set: (key: string, value: ExecutionControllerState) => {
          if (key === 'controller') state = value
          else privateState.set(key, value)
        },
        clear: (key: string) => privateState.delete(key),
        run: async <A>(_name: string, work: () => Promise<A>) => work(),
        date: { now: async () => now },
        request: () => ({ id: `inv_idlefailure${invocation}`, attemptCompletedSignal: new AbortController().signal }),
        genericSend: (delivery: { readonly parameter: unknown; readonly delay?: number }) => {
          queued.push({
            parameter: Result.getOrThrow(decodeExecutionControllerTick(delivery.parameter)),
            delay: delivery.delay ?? 0,
          })
          return { invocationId: Promise.resolve(InvocationIdParser.fromString(`inv_idlehealth${queued.length}`)) }
        },
        invocation: () => ({ cancel: () => undefined }),
      } as unknown as ControllerContext
      const readiness = async () => {
        const current = readyState()
        const operational = await object.health(context as unknown as ObjectSharedContext, {})
        const transition = deriveHealthTransition(
          {
            ...current,
            executionController: {
              configured: true,
              controllerKey: command.controllerKey,
              planHash: controllerPlanHash,
              status: null,
              readAvailable: true,
              checkedAt: new Date(now).toISOString(),
              error: null,
            },
          },
          {
            config,
            results: {
              postgresql: { _tag: 'Available', value: undefined },
              tigerBeetle: { _tag: 'Available', value: undefined },
              broker: null,
              executionController: { _tag: 'Available', value: { operational, status: projected } },
              cycle: {
                _tag: 'Available',
                value: {
                  current: null,
                  last: null,
                  unfinishedCycleCount: 0,
                  authority: null,
                  reconciliation: null,
                  mutations: {
                    eventCount: 0,
                    recoveryFoundCount: 0,
                    approvedIntentCount: 0,
                    acknowledgedIntentCount: 0,
                    unresolvedCount: 0,
                    oldestUnresolvedAt: null,
                    latestOccurredAt: null,
                  },
                },
              },
            },
            broker: undefined,
            cycleFiber: { _tag: 'NotProvided' },
            clock: { _tag: 'Available', checkedAt: new Date(now).toISOString(), checkedAtMs: now },
          },
        )
        return readinessResponseDecision(transition.next, { nowMs: now, leaseMs: 1_000 })
      }
      expect((await readiness()).status).toBe(200)
      await object.wake(context, {
        schemaVersion: 'bayn.execution-wakeup.v1',
        _tag: 'BrokerObservation',
        sourceRevision,
        eventId: hash('e'),
        snapshotHash: hash('e'),
        observedAt: completedAt,
      })
      const acceptedAt = state.wakeAcceptedAt
      expect(acceptedAt).toBe(completedAt)
      for (invocation = 1; invocation <= 120; invocation++) {
        const delivery = queued.shift()
        if (delivery === undefined) throw new Error('failed execution did not retain its recovery delivery')
        now += delivery.delay
        await object.tick(context, delivery.parameter)
        expect(state.wakeAcceptedAt).toBe(acceptedAt)
      }
      expect(now - Date.parse(completedAt)).toBeGreaterThan(config.cycleStallThresholdMs)
      expect(pendingReads).toBe(120)
      expect(projects).toBe(0)
      expect(projectionAttempts).toBe(fault === 'completion projection' ? 120 : 0)
      expect(state.nextSequence).toBe(command.sequence)
      expect((await readiness()).status).toBe(503)
      healthy = true
      const delivery = queued.shift()
      if (delivery === undefined) throw new Error('recovery delivery disappeared')
      now += delivery.delay
      await object.tick(context, delivery.parameter)
      expect(projects).toBe(1)
      expect(state.nextSequence).toBe(command.sequence + 1)
      expect(state.wakeAcceptedAt).toBeUndefined()
      expect(state.wakeScheduledSequence).toBeUndefined()
      now += config.cycleStallThresholdMs * 2
      expect((await readiness()).status).toBe(200)
    },
  )

  test('an uncertain projection replays the original expiry without reloading the committed jobs', async () => {
    const job = pendingJob('2026-08-13T18:00:07.000Z')
    let reads = 0
    let advances = 0
    let projects = 0
    let persisted: ExecutionControllerStatus | null = null
    const makeBound = bindPendingDriver(
      {
        ...driver,
        advance: Effect.sync(() => {
          advances++
          return { observation: windowClosedObservation }
        }),
      },
      Effect.sync(() => {
        reads++
        return [job]
      }),
    )
    const store: ExecutionControllerStatusStoreShape = {
      read: () => Effect.sync(() => persisted),
      project: (candidate) =>
        Effect.sync(() => {
          projects++
          persisted = candidate
        }).pipe(
          Effect.andThen(
            Effect.fail(
              new ExecutionControllerStatusStoreError({
                operation: 'project',
                failure: 'query',
                message: 'commit acknowledgement lost',
              }),
            ),
          ),
        ),
    }
    const [first, replay] = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(completedAt))
        const bound = yield* makeBound
        const first = yield* executeNativeExecutionAdvance(command, bound, store, controllerPlanHash)
        expect(reads).toBe(1)
        const replay = yield* executeNativeExecutionAdvance(command, bound, store, controllerPlanHash)
        return [first, replay] as const
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(reads).toBe(1)
    expect(advances).toBe(1)
    expect(projects).toBe(1)
    expect(first.outcome.nextWakeAt).toBe(job.expiresAt)
    expect(replay.outcome).toEqual(first.outcome)
  })

  test('blocked historical expense cleanup cannot delay serialized protection advances', async () => {
    let cleanupStarts = 0
    let cleanupFinalizers = 0
    let advances = 0
    const nextWakeAt = '2026-08-13T18:00:05.000Z'
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const entered = yield* Deferred.make<void>()
          const cleanup = Effect.gen(function* () {
            cleanupStarts += 1
            yield* Deferred.succeed(entered, undefined)
            return yield* Effect.never
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                cleanupFinalizers += 1
              }),
            ),
          )
          const forbidden = () => Effect.die('blocked cleanup must not reach other expense or provider work')
          const work = {
            pending: () => Effect.succeed([]),
            settleExpired: (_accountId: string) => cleanup,
            resume: forbidden,
            read: forbidden,
            claim: forbidden,
          } satisfies typeof JevInferenceWorkStore.Service
          const expense = yield* runInferenceExpensePass(
            {
              newSources: forbidden(),
              freeze: forbidden,
              pending: forbidden(),
              acknowledge: forbidden,
              settleExpiredTerminalBatches: forbidden(),
              settleExpiredInferenceWork: work.settleExpired(brokerAccountId),
            },
            { request: forbidden },
          ).pipe(Effect.forkScoped)
          yield* Deferred.await(entered)
          const captured = Context.make(AuthorityGenerationStore, {
            readAuthorityState: Effect.succeed({
              schemaVersion: 'bayn.paper-authority.v1' as const,
              generationHash: hash('1'),
              maximum: Authority.Execution,
              effective: Authority.Execution,
              kill: KillState.Clear,
              version: 1,
              updatedAt: completedAt,
            }),
            ensureAuthorityGeneration: forbidden,
            readOrInitializeObserveAuthority: forbidden,
            readResearchAuthorityGeneration: forbidden,
            readAuthorityGenerationLineage: forbidden,
          }).pipe(Context.add(JevInferenceWorkStore, work)) as Context.Context<RecoveryFirstRuntime>
          const bound = yield* bindRecoveryFirstCycleDriver(
            {
              nextDelayMs: 30_000,
              advance: Effect.sync(() => {
                advances += 1
                return {
                  nextWakeAt,
                  observation: {
                    result: 'SUCCESS' as const,
                    outcome: 'RECOVERED' as const,
                    recoveryAction: 'WAITING' as const,
                    waitReason: 'JEV_POSITION_HELD' as const,
                    observedAt: completedAt,
                  },
                }
              }),
            },
            executionBuild,
          ).pipe(Effect.provideContext(captured))
          const protection = yield* Effect.all([bound.advance, bound.advance], { concurrency: 1 }).pipe(
            Effect.timeout('1 second'),
            Effect.forkChild({ startImmediately: true }),
          )
          yield* TestClock.adjust('1 second')
          const results = yield* Fiber.join(protection)
          expect(results.map((result) => result.nextWakeAt)).toEqual([nextWakeAt, nextWakeAt])
          expect(advances).toBe(2)
          expect(cleanupStarts).toBe(1)
          expect(cleanupFinalizers).toBe(0)
          yield* Fiber.interrupt(expense)
          expect(cleanupFinalizers).toBe(1)
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    )
  })

  const observePreflight = <E>(read: Effect.Effect<readonly unknown[], E>) => {
    const original = plan({ brokerAccess: 'read-only' })
    const { capitalActivationRequestJson: _request, ...config } = original.config
    const sql = (() => read) as unknown as PgClient.PgClient
    return nativeActivationPreflight({ ...original, config }).pipe(Effect.provideService(PgClient.PgClient, sql))
  }
  const authorityRow = {
    schema_version: 'bayn.paper-authority.v1',
    generation_hash: 'a'.repeat(64),
    maximum: 'OBSERVE',
    effective: 'OBSERVE',
    kill_state: 'CLEAR',
    reason: null,
    version: '1',
    updated_at: '2026-11-05T18:00:00.000Z',
    observed_at: new Date('2026-11-05T18:01:00.000Z'),
    replaces_account: false,
  }

  test.each([{ rows: [] }, { rows: [authorityRow] }])(
    'authority preflight reads once without initializing or replacing execution resources: %j',
    async ({ rows }) => {
      let reads = 0
      await Effect.runPromise(
        observePreflight(
          Effect.sync(() => {
            reads += 1
            return rows
          }),
        ),
      )
      expect(reads).toBe(1)
    },
  )

  test('authority preflight recognizes a different configured account', async () => {
    const result = await Effect.runPromise(
      observePreflight(
        Effect.succeed([{ ...authorityRow, maximum: 'PAPER', effective: 'PAPER', replaces_account: true }]),
      ).pipe(Effect.result),
    )
    expect(Result.isSuccess(result)).toBe(true)
  })

  test.each([
    { ...authorityRow, maximum: 'PAPER', effective: 'PAPER' },
    { ...authorityRow, maximum: 'invalid' },
    { ...authorityRow, version: '0' },
    { ...authorityRow, updated_at: '2026-11-05T18:02:00.000Z' },
    { ...authorityRow, replaces_account: null },
  ])('authority preflight rejects incompatible or invalid durable state: %j', async (row) => {
    const result = await Effect.runPromise(observePreflight(Effect.succeed([row])).pipe(Effect.result))
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) expect(result.failure).toBeInstanceOf(NativeActivationPreflightError)
  })

  test('authority preflight retains typed read failures and propagates defects', async () => {
    const failure = new Error('database unavailable')
    const result = await Effect.runPromise(observePreflight(Effect.fail(failure)).pipe(Effect.result))
    expect(result).toMatchObject({ _tag: 'Failure', failure: { cause: failure } })
    const defect = await Effect.runPromiseExit(observePreflight(Effect.die(failure)))
    expect(Exit.isFailure(defect)).toBe(true)
    if (Exit.isFailure(defect)) expect(Cause.hasDies(defect.cause)).toBe(true)
  })

  test.each(['timeout', 'interruption'])(
    'authority preflight cancels its read and finalizes once on %s',
    async (kind) => {
      let released = 0
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const started = yield* Deferred.make<void>()
          const read = Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined)
            return yield* Effect.never
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                released += 1
              }),
            ),
          )
          const fiber = yield* Effect.forkChild(observePreflight(read))
          yield* Deferred.await(started)
          if (kind === 'timeout') yield* TestClock.adjust(30_000)
          else yield* Fiber.interrupt(fiber)
          return yield* Fiber.await(fiber)
        }).pipe(Effect.provide(TestClock.layer())),
      )
      expect(Exit.isFailure(result)).toBe(true)
      expect(released).toBe(1)
      if (Exit.isFailure(result) && kind === 'timeout') {
        expect(Cause.hasFails(result.cause)).toBe(true)
      }
    },
  )
  test('retains exact Jev observation references across stores, waiting, recovery and subsequent passes', async () => {
    const firstHash = hash('b')
    const recoveredHash = hash('a')
    const candidate = {
      contentHash: firstHash,
      payload: { schemaVersion: 'bayn.jev-observation.v1' },
    } as CandidateObservation
    const batch = { plan: { observationHash: recoveredHash }, result: null } as JevBatchEvidence
    const momentum = makeRepeatedMomentumPolicy(fixtureRuntime.definition.parameters)
    const retainedPolicies: Array<Parameters<CandidateObservationStore['Service']['record']>[1]> = []
    const sessionState = { morningOrbTakenSymbols: ['COHR'], middayReversionCompleted: true }
    let advances = 0
    const currentDriver = {
      ...driver,
      advance: Effect.gen(function* () {
        if (++advances === 1) {
          const observations = yield* CandidateObservationStore
          const readSessionState = observations.readIntradayAlphaSessionState
          if (readSessionState === undefined) return yield* Effect.die('Wrapped store lost session history')
          const history = yield* readSessionState({
            cycleId: hash('d'),
            accountId: 'paper-fixture',
            sessionDate: '2026-09-04',
            strategyProtocolHash: hash('e'),
          }).pipe(Effect.orDie)
          expect(history).toEqual(sessionState)
          yield* observations.record(candidate, momentum).pipe(Effect.orDie)
          yield* observations.record(candidate).pipe(Effect.orDie)
          yield* (yield* JevBatchStore).finish(hash('c')).pipe(Effect.orDie)
        }
        return { observation: windowClosedObservation }
      }),
    }
    const context = Context.make(CandidateObservationStore, {
      record: (_source, policy) =>
        Effect.sync(() => {
          retainedPolicies.push(policy)
        }),
      latestJevWindowEnd: () => Effect.succeed(Option.none()),
      readIntradayAlphaSessionState: () => Effect.succeed(sessionState),
    }).pipe(
      Context.add(JevBatchStore, {
        read: () => Effect.succeed(batch),
        pending: () => Effect.succeed([]),
        begin: () => Effect.succeed({ ...batch, dispatches: [] }),
        complete: () => Effect.succeed(batch),
        finish: () => Effect.succeed(batch),
      }),
    ) as Context.Context<RecoveryFirstRuntime>
    const results = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const bound = yield* bindRecoveryFirstCycleDriver(currentDriver, executionBuild).pipe(
            Effect.provideContext(context),
          )
          return [yield* bound.advance, yield* bound.advance]
        }),
      ),
    )
    expect(results[0]?.observation).toEqual({
      ...windowClosedObservation,
      executionBuild,
      jevObservationReferences: { hashes: [recoveredHash, firstHash], complete: true },
      alphaObservationReferences: { hashes: [], complete: true },
    })
    expect(results[1]?.observation).toEqual({
      ...windowClosedObservation,
      executionBuild,
      jevObservationReferences: { hashes: [], complete: true },
      alphaObservationReferences: { hashes: [], complete: true },
    })
    expect(retainedPolicies).toEqual([momentum, undefined])
  })

  test.each([false, true])(
    'failed Jev store access preserves earlier references without claiming completeness (%s)',
    async (retainEarlier) => {
      const failure = operationalError({ component: 'database', operation: 'fixture', message: 'record failed' })
      const candidate = {
        contentHash: hash('a'),
        payload: { schemaVersion: 'bayn.jev-observation.v1' },
      } as CandidateObservation
      const context = Context.make(CandidateObservationStore, {
        record: (observation) => (observation.contentHash === hash('b') ? Effect.void : Effect.fail(failure)),
        latestJevWindowEnd: () => Effect.succeed(Option.none()),
      }).pipe(
        Context.add(JevBatchStore, {
          read: () => Effect.succeed(null),
          pending: () => Effect.succeed([]),
          begin: () => Effect.fail(failure),
          complete: () => Effect.fail(failure),
          finish: () => Effect.fail(failure),
        }),
      ) as Context.Context<RecoveryFirstRuntime>
      const result = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const bound = yield* bindRecoveryFirstCycleDriver(
              {
                ...driver,
                advance: Effect.gen(function* () {
                  if (retainEarlier)
                    yield* (yield* CandidateObservationStore)
                      .record({ ...candidate, contentHash: hash('b') })
                      .pipe(Effect.orDie)
                  yield* (yield* CandidateObservationStore).record(candidate).pipe(Effect.ignore)
                  return {
                    observation: {
                      result: 'FAILURE' as const,
                      observedAt: completedAt,
                      operation: 'build-decision' as const,
                      failure: 'database' as const,
                      message: 'record failed',
                    },
                  }
                }),
              },
              executionBuild,
            ).pipe(Effect.provideContext(context))
            return yield* bound.advance
          }),
        ),
      )
      expect(result.observation).toMatchObject({
        result: 'FAILURE',
        jevObservationReferences: { hashes: retainEarlier ? [hash('b')] : [], complete: false },
      })
    },
  )

  test.each(['overflow', 'malformed', 'instrumentation-failure'] as const)(
    'Jev reference %s does not change pass results',
    async (mode) => {
      const context = Context.make(CandidateObservationStore, {
        record: () => Effect.void,
        latestJevWindowEnd: () => Effect.succeed(Option.none()),
      }).pipe(
        Context.add(JevBatchStore, {
          read: () => Effect.succeed(null),
          pending: () => Effect.succeed([]),
          begin: () => Effect.die('unused'),
          complete: () => Effect.die('unused'),
          finish: () => Effect.die('unused'),
        }),
      ) as Context.Context<RecoveryFirstRuntime>
      let writes = 0
      const result = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const bound = yield* bindRecoveryFirstCycleDriver(
              {
                ...driver,
                advance: Effect.gen(function* () {
                  const store = yield* CandidateObservationStore
                  for (let index = 20; index > 0; index--) {
                    const candidate = {
                      get contentHash() {
                        if (mode === 'instrumentation-failure') throw new Error('evidence unavailable')
                        return mode === 'malformed' ? 'invalid' : index.toString(16).padStart(64, '0')
                      },
                      payload: { schemaVersion: 'bayn.jev-observation.v1' },
                    } as CandidateObservation
                    yield* store.record(candidate).pipe(Effect.orDie)
                    writes++
                  }
                  return { observation: windowClosedObservation, nextDelayMs: 1_000 }
                }),
              },
              executionBuild,
            ).pipe(Effect.provideContext(context))
            return yield* bound.advance
          }),
        ),
      )
      expect(writes).toBe(20)
      expect(result.nextDelayMs).toBe(1_000)
      expect(result.observation).toEqual({
        ...windowClosedObservation,
        executionBuild,
        jevObservationReferences: {
          hashes:
            mode === 'overflow'
              ? Array.from({ length: 16 }, (_, index) => (index + 5).toString(16).padStart(64, '0'))
              : [],
          complete: false,
        },
        alphaObservationReferences: { hashes: [], complete: true },
      })
    },
  )

  test.each(['complete', 'failure', 'overflow', 'malformed', 'instrumentation-failure'] as const)(
    'retains independent alpha references with %s source evidence and no Jev batch store',
    async (mode) => {
      const failure = operationalError({ component: 'database', operation: 'fixture', message: 'record failed' })
      let writes = 0
      const context = Context.make(CandidateObservationStore, {
        record: () =>
          Effect.suspend(() => {
            writes++
            return mode === 'failure' && writes > 1 ? Effect.fail(failure) : Effect.void
          }),
        latestJevWindowEnd: () => Effect.succeed(Option.none()),
      }) as Context.Context<RecoveryFirstRuntime>
      const results = await Effect.runPromise(
        Effect.gen(function* () {
          let pass = 0
          const bound = yield* bindRecoveryFirstCycleDriver(
            {
              ...driver,
              advance: Effect.gen(function* () {
                if (pass++ === 0) {
                  const store = yield* CandidateObservationStore
                  for (let index = 0; index < (mode === 'overflow' ? 20 : 2); index++) {
                    const candidate = {
                      payload: { schemaVersion: 'bayn.intraday-alpha-observation.v2' },
                      get contentHash() {
                        if (mode === 'instrumentation-failure') throw new Error('reference unavailable')
                        return mode === 'malformed' ? 'invalid' : index.toString(16).padStart(64, '0')
                      },
                    } as CandidateObservation
                    yield* store.record(candidate).pipe(Effect.ignore)
                    // A duplicate successful reference must not consume the bounded inventory.
                    if (mode === 'complete') yield* store.record(candidate).pipe(Effect.orDie)
                  }
                }
                return { observation: windowClosedObservation, nextDelayMs: 1000 }
              }),
            },
            executionBuild,
          ).pipe(Effect.provideContext(context))
          return [yield* bound.advance, yield* bound.advance]
        }),
      )
      const expectedCount = mode === 'overflow' ? 16 : mode === 'complete' ? 2 : mode === 'failure' ? 1 : 0
      expect(results[0]?.observation).toMatchObject({
        ...windowClosedObservation,
        alphaObservationReferences: {
          hashes: Array.from({ length: expectedCount }, (_, index) => index.toString(16).padStart(64, '0')),
          complete: mode === 'complete',
        },
        jevObservationReferences: { hashes: [], complete: false },
      })
      expect(results[0]?.nextDelayMs).toBe(1000)
      expect(results[1]?.observation.alphaObservationReferences).toEqual({ hashes: [], complete: true })
      expect(writes).toBe(mode === 'overflow' ? 20 : mode === 'complete' ? 4 : 2)
    },
  )

  test('bootstraps controller persistence before exposing the projection runtime and fails closed on acquisition error', async () => {
    let acquired = 0
    let released = 0
    const projection = ManagedRuntime.make(
      Layer.effect(
        ExecutionControllerStatusStore,
        Effect.acquireRelease(
          Effect.sync(() => {
            acquired += 1
            return statusStore((candidate) => ({ _tag: 'Applied', status: candidate }))
          }),
          () =>
            Effect.sync(() => {
              released += 1
            }),
        ),
      ),
    )

    expect(acquired).toBe(0)
    await Effect.runPromise(initializeNativeExecutionProjectionRuntime(projection))
    expect(acquired).toBe(1)
    await projection.dispose()
    expect(released).toBe(1)

    const failure = new Error('migration bootstrap failed')
    const failedProjection = ManagedRuntime.make(Layer.effect(ExecutionControllerStatusStore, Effect.fail(failure)))
    const observed = await Effect.runPromise(Effect.flip(initializeNativeExecutionProjectionRuntime(failedProjection)))
    await failedProjection.dispose()

    expect(observed).toMatchObject({
      operation: 'initialize',
      message: 'native execution controller persistence bootstrap failed',
      cause: failure,
    })

    const defect = new Error('projection invariant defect')
    const defectingProjection = ManagedRuntime.make(Layer.effect(ExecutionControllerStatusStore, Effect.die(defect)))
    const defectExit = await Effect.runPromise(
      Effect.exit(initializeNativeExecutionProjectionRuntime(defectingProjection)),
    )
    await defectingProjection.dispose()

    expect(Exit.isFailure(defectExit)).toBe(true)
    if (Exit.isFailure(defectExit)) {
      expect(defectExit.cause.reasons.some((reason) => Cause.isDieReason(reason) && reason.defect === defect)).toBe(
        true,
      )
      expect(defectExit.cause.reasons.some(Cause.isFailReason)).toBe(false)
    }
  })

  test('keeps the owned execution runtime lazy until its first driver acquisition', async () => {
    let acquired = 0
    let released = 0
    const execution = ManagedRuntime.make(
      Layer.merge(
        Layer.effect(
          ExecutionCycleDriver,
          Effect.acquireRelease(
            Effect.sync(() => {
              acquired += 1
              return driver
            }),
            () =>
              Effect.sync(() => {
                released += 1
              }),
          ),
        ),
        appliedStatusLayer,
      ),
    )

    expect(acquired).toBe(0)

    await execution.runPromise(ExecutionCycleDriver.pipe(Effect.asVoid))
    expect(acquired).toBe(1)
    await execution.dispose()
    expect(released).toBe(1)
  })

  test('interrupts an in-flight controller persistence bootstrap before releasing its acquired resource', async () => {
    const events: string[] = []

    await Effect.runPromise(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>()
        const managedProjection = ManagedRuntime.make(
          Layer.effect(
            ExecutionControllerStatusStore,
            Effect.acquireRelease(
              Effect.sync(() => {
                events.push('acquired')
              }),
              () =>
                Effect.sync(() => {
                  events.push('released')
                }),
            ).pipe(
              Effect.andThen(Deferred.succeed(started, undefined)),
              Effect.andThen(
                Effect.never.pipe(
                  Effect.onInterrupt(() =>
                    Effect.sync(() => {
                      events.push('interrupted')
                    }),
                  ),
                ),
              ),
              Effect.as(statusStore((candidate) => ({ _tag: 'Applied', status: candidate }))),
            ),
          ),
        )
        let bootstrapSignal: AbortSignal | undefined
        const projection = {
          ...managedProjection,
          runPromiseExit: ((effect, options) => {
            bootstrapSignal = options?.signal
            bootstrapSignal?.addEventListener(
              'abort',
              () => {
                events.push('signal-aborted')
              },
              { once: true },
            )
            return managedProjection.runPromiseExit(effect, options)
          }) as typeof managedProjection.runPromiseExit,
        } as typeof managedProjection

        const bootstrap = yield* Effect.forkChild(
          Effect.scoped(
            Effect.acquireRelease(Effect.succeed(projection), (runtime) => runtime.disposeEffect).pipe(
              Effect.flatMap(initializeNativeExecutionProjectionRuntime),
            ),
          ),
        )
        yield* Deferred.await(started)
        expect(events).toEqual(['acquired'])

        yield* Fiber.interrupt(bootstrap)
        expect(bootstrapSignal?.aborted).toBe(true)
        expect(events).toEqual(['acquired', 'signal-aborted', 'interrupted', 'released'])
      }),
    )
  })

  test('keeps the Restate controller protocol stable across worker and trading-plan changes', () => {
    const first = executionControllerConfig(plan())
    const replay = executionControllerConfig(plan())
    const changedPlans = [
      plan({ imageDigest: `sha256:${hash('a')}` }),
      plan({ reconciliationStaleThresholdMs: 180_000 }),
      plan({ persistedGrantHash: hash('d') }),
      plan({ brokerAccess: 'read-only' }),
      plan({ capitalAuthorityKind: 'none' }),
      plan({ tigerBeetleClusterId: 2_002n }),
      plan({ tigerBeetleLedger: 7_002 }),
    ].map(executionControllerConfig)

    expect(Result.isSuccess(first)).toBe(true)
    expect(replay).toEqual(first)
    if (Result.isFailure(first)) return
    expect(first.success.controllerKey).toBe(command.controllerKey)
    expect(first.success.planHash).toBe(executionControllerPlanHash)
    for (const changed of changedPlans) {
      expect(Result.isSuccess(changed)).toBe(true)
      if (Result.isSuccess(changed)) expect(changed.success.planHash).toBe(first.success.planHash)
    }
    expect(nativeExecutionRuntimeInitializationTimeoutMs(30_000)).toBe(150_000)
  })

  test('the native worker executes exactly one bounded pass for one Restate advance', async () => {
    let advances = 0
    const captured = await Effect.runPromise(
      bindRecoveryFirstCycleDriver(
        {
          ...driver,
          advance: Effect.sync(() => {
            advances++
            return { observation: windowClosedObservation }
          }),
        },
        executionBuild,
      ).pipe(Effect.provideContext(Context.empty() as Context.Context<RecoveryFirstRuntime>)),
    )
    await Effect.runPromise(
      executeNativeExecutionAdvance(
        command,
        captured,
        statusStore((candidate) => ({ _tag: 'Applied', status: candidate })),
        controllerPlanHash,
      ),
    )
    expect(advances).toBe(1)
  })

  test('keeps replacement registration and projection writer-fence-free until the first execution tick', async () => {
    let acquired = 0
    let released = 0
    let preflights = 0
    const context = Context.empty() as Context.Context<RecoveryFirstRuntime>
    const executionResources = Layer.merge(
      makeExecutionCycleDriverLive(
        30_000,
        Effect.acquireRelease(
          Effect.sync(() => {
            acquired += 1
            return undefined
          }),
          () =>
            Effect.sync(() => {
              released += 1
            }),
        ).pipe(
          Effect.andThen(bindRecoveryFirstCycleDriver(driver, executionBuild).pipe(Effect.provideContext(context))),
        ),
      ),
      appliedStatusLayer,
    )
    const hostRunner = {
      runPromise: <A, E>(effect: Effect.Effect<A, E>, options?: { readonly signal?: AbortSignal }) =>
        Effect.runPromise(effect, options),
    }
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const managed = yield* ScopedRef.fromAcquire(managedInScope(executionResources))
          const projectionManaged = yield* managedInScope(appliedStatusLayer)
          const runtime = makeRecoveringManagedNativeExecutionRuntimeAdapter(
            managed,
            executionResources,
            projectionManaged,
            hostRunner,
            controllerPlanHash,
            async () => {
              preflights += 1
            },
          )

          expect(acquired).toBe(0)
          yield* Effect.promise(() => runtime.prepareActivation(new AbortController().signal))
          expect(preflights).toBe(1)
          expect(acquired).toBe(0)
          yield* Effect.promise(() => runtime.log('info', 'inactive worker discovery', {}))
          expect(acquired).toBe(0)
          yield* Effect.promise(() =>
            runtime.projectState(
              command.controllerKey,
              {
                schemaVersion: 1,
                active: false,
                epoch: command.epoch + 1,
                planHash: controllerPlanHash,
                sourceRevision,
                initialSequence: command.sequence,
                nextSequence: command.sequence + 1,
                lastCompletion: {
                  sequence: command.sequence,
                  outcome: ExecutionControllerOutcome.Blocked,
                  receiptHash: hash('2'),
                  completedAt,
                },
              },
              new AbortController().signal,
            ),
          )
          expect(acquired).toBe(0)
          yield* Effect.promise(() => runtime.advance(command, new AbortController().signal))
          yield* Effect.promise(() =>
            runtime.advance({ ...command, sequence: command.sequence + 1 }, new AbortController().signal),
          )
          expect(acquired).toBe(1)
        }),
      ),
    )
    expect(released).toBe(1)
  })

  test('managed execution uses the replacement driver and retains its Jev references', async () => {
    const calls: string[] = []
    let rebind = false
    const candidate = {
      contentHash: hash('b'),
      payload: { schemaVersion: 'bayn.jev-observation.v1' },
    } as CandidateObservation
    const resources = Context.make(CandidateObservationStore, {
      record: () => Effect.void,
      latestJevWindowEnd: () => Effect.succeed(Option.none()),
    }).pipe(
      Context.add(JevBatchStore, {
        read: () => Effect.succeed(null),
        pending: () => Effect.succeed([]),
        begin: () => Effect.die('unused'),
        complete: () => Effect.die('unused'),
        finish: () => Effect.die('unused'),
      }),
    ) as Context.Context<RecoveryFirstRuntime>
    const bound = await Effect.runPromise(
      Effect.gen(function* () {
        const initial = {
          driver: {
            ...driver,
            advance: Effect.sync(() => {
              calls.push('restricted')
              rebind = true
              return { observation: windowClosedObservation }
            }),
          },
          needsRebind: Effect.sync(() => rebind),
        }
        const replacement = {
          driver: {
            ...driver,
            advance: Effect.gen(function* () {
              calls.push('successor')
              yield* (yield* CandidateObservationStore).record(candidate).pipe(Effect.orDie)
              return { observation: windowClosedObservation }
            }),
          },
          needsRebind: Effect.succeed(false),
        }
        const current = yield* makeRebindingCycleDriver(initial, Effect.succeed(replacement))
        return yield* bindRecoveryFirstCycleDriver(current, executionBuild)
      }).pipe(Effect.provideContext(resources)),
    )
    await withExecutionRuntime(Effect.succeed(bound), async (runtime) => {
      await runtime.advance(command, new AbortController().signal)
      await runtime.advance({ ...command, sequence: command.sequence + 1 }, new AbortController().signal)
    })
    const evidence = await Effect.runPromise(bound.advance)
    expect(evidence.observation.jevObservationReferences).toEqual({ hashes: [hash('b')], complete: true })
    expect(calls).toEqual(['restricted', 'successor', 'successor'])
  })

  test('reacquires execution resources after an initialization failure', async () => {
    let acquired = 0
    let released = 0
    const failure = new Error('transient dependency unavailable')
    const executionResources = Layer.merge(
      Layer.effect(
        ExecutionCycleDriver,
        Effect.acquireRelease(
          Effect.sync(() => {
            acquired += 1
            return acquired
          }),
          () =>
            Effect.sync(() => {
              released += 1
            }),
        ).pipe(Effect.flatMap((attempt) => (attempt === 1 ? Effect.fail(failure) : Effect.succeed(driver)))),
      ),
      appliedStatusLayer,
    )
    const hostRunner = {
      runPromise: <A, E>(effect: Effect.Effect<A, E>, options?: { readonly signal?: AbortSignal }) =>
        Effect.runPromise(effect, options),
    }

    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const managed = yield* ScopedRef.fromAcquire(managedInScope(executionResources))
          const projectionManaged = yield* managedInScope(appliedStatusLayer)
          const runtime = makeRecoveringManagedNativeExecutionRuntimeAdapter(
            managed,
            executionResources,
            projectionManaged,
            hostRunner,
            controllerPlanHash,
            () => Promise.resolve(),
          )
          const first = yield* Effect.tryPromise({
            try: () => runtime.advance(command, new AbortController().signal),
            catch: (cause) => cause,
          }).pipe(Effect.flip)
          const second = yield* Effect.promise(() =>
            runtime.advance({ ...command, sequence: command.sequence + 1 }, new AbortController().signal),
          )
          return { first, second }
        }),
      ),
    )

    expect(result.first).toBe(failure)
    expect(result.second.outcome).toMatchObject({ _tag: 'Waiting', nextDelayMs: 1 })
    expect(acquired).toBe(2)
    expect(released).toBe(2)
  })

  test('times out stalled driver preparation and finalizes acquired resources exactly once', async () => {
    let released = 0
    const failure = await Effect.runPromise(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>()
        const resources = makeExecutionCycleDriverLive(
          20,
          Effect.acquireRelease(Deferred.succeed(started, undefined), () =>
            Effect.sync(() => {
              released++
            }),
          ).pipe(Effect.andThen(Effect.never)),
        )
        const pending = yield* Layer.build(resources).pipe(Effect.scoped, Effect.forkChild)
        yield* Deferred.await(started)
        yield* TestClock.adjust(nativeExecutionRuntimeInitializationTimeoutMs(20))
        return yield* Fiber.join(pending).pipe(Effect.flip)
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(failure).toBeInstanceOf(NativeExecutionRuntimeError)
    expect(failure).toMatchObject({ operation: 'initialize' })
    expect(released).toBe(1)
  })

  test('projects the exact completed tick before returning the compact Restate result', async () => {
    let projected: ExecutionControllerStatus | undefined
    const result = await Effect.runPromise(
      executeNativeExecutionAdvance(
        command,
        driver,
        statusStore((candidate) => {
          projected = candidate
          return { _tag: 'Applied', status: candidate }
        }),
        controllerPlanHash,
      ),
    )

    expect(result.outcome).toMatchObject({ _tag: 'Waiting', nextDelayMs: 1 })
    expect(result).toMatchObject({
      observationSummary: {
        schemaVersion: executionAdvanceObservationSummarySchemaVersion,
        result: 'SUCCESS',
        outcome: 'WINDOW_CLOSED',
        hasHeldPositionEvidence: false,
        hasPositionMarks: false,
      },
    })
    expect('observation' in result).toBe(false)
    expect(projected).toMatchObject({
      controllerKey: command.controllerKey,
      planHash: controllerPlanHash,
      epoch: command.epoch,
      nextSequence: command.sequence + 1,
      lastSequence: command.sequence,
      lastOutcome: 'Waiting',
      lastReceiptHash: result.outcome.receiptHash,
      lastPass: { ...windowClosedObservation, executionIssuedAt: command.issuedAt },
    })
    if (projected === undefined || !executionControllerStatusHasCompletion(projected)) {
      throw new Error('completed execution did not project completion evidence')
    }
    expect(projected.nextDueAt).toBeUndefined()
    expect(result.outcome).not.toHaveProperty('nextWakeAt')
  })

  test.each([
    [7_000, 3_000],
    [7_000, 8_000],
    [30_000, 2_000],
    [31_000, 2_000],
    [100_000, 2_000],
    [259_200_000, 2_000],
  ])('preserves an absolute wake %dms ahead across %dms of work and projected replay', async (dueMs, elapsedMs) => {
    const start = Date.parse(completedAt)
    const nextWakeAt = new Date(start + dueMs).toISOString()
    const delay = Math.min(30_000, dueMs)
    let projected: ExecutionControllerStatus | null = null
    let advances = 0
    const store: ExecutionControllerStatusStoreShape = {
      read: () => Effect.succeed(projected),
      project: (candidate) =>
        Effect.sync(() => {
          projected = candidate
          return { _tag: 'Applied', status: candidate }
        }),
    }
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.adjust(start)
        const boundedDriver = {
          ...driver,
          advance: Effect.gen(function* () {
            advances += 1
            yield* TestClock.adjust(elapsedMs)
            return { observation: windowClosedObservation, nextDelayMs: delay, nextWakeAt }
          }),
        }
        const first = yield* executeNativeExecutionAdvance(command, boundedDriver, store, controllerPlanHash)
        const completed = Result.getOrThrow(
          completeExecutionControllerTick(
            controllerState(),
            { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: command.epoch, sequence: command.sequence },
            first,
            sourceRevision,
          ),
        )
        yield* projectExecutionControllerState(command.controllerKey, completed, store)
        yield* TestClock.adjust(20_000)
        const replayed = yield* executeNativeExecutionAdvance(command, boundedDriver, store, controllerPlanHash)
        expect(replayed).toEqual(first)
        return first
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(advances).toBe(1)
    const expectedDelay = Math.min(86_400_000, Math.max(1, dueMs - elapsedMs))
    expect(result.outcome.nextDelayMs).toBe(expectedDelay)
    expect(result.outcome.nextWakeAt).toBe(nextWakeAt)
    expect(projected).toMatchObject({
      nextDueAt: nextWakeAt,
      lastPass: { nextWakeAt },
    })
  })

  test('a retained completion replays its persisted absolute deadline without another pass', async () => {
    const retained = status({ lastPass: windowClosedObservation })
    const result = await Effect.runPromise(
      executeNativeExecutionAdvance(
        command,
        { ...driver, advance: Effect.die('old completion must replay without a new pass') },
        { read: () => Effect.succeed(retained), project: () => Effect.die('old completion must not be rewritten') },
        controllerPlanHash,
      ),
    )
    expect(result.outcome.nextWakeAt).toBe(retained.nextDueAt)
    expect(result.outcome.nextDelayMs).toBe(30_000)
  })

  test('projects active controller state before its first completion without inventing evidence', async () => {
    const capture = captureProjection()
    await Effect.runPromise(projectExecutionControllerState(command.controllerKey, controllerState(), capture.store))
    expect(capture.projected()).toEqual({
      schemaVersion: 1,
      controllerKey: command.controllerKey,
      planHash: controllerPlanHash,
      active: true,
      epoch: command.epoch,
      nextSequence: command.sequence,
    })
  })

  test('keeps retained pass evidence in PostgreSQL while projecting its compact Restate state', async () => {
    const retained = status({ lastPass: windowClosedObservation })
    if (retained.nextDueAt === undefined) throw new Error('retained projection fixture must contain a next due time')
    const capture = captureProjection(retained, 'Replayed')
    await Effect.runPromise(
      projectExecutionControllerState(
        command.controllerKey,
        controllerState({
          nextSequence: command.sequence + 1,
          lastCompletion: completionFrom(retained),
          nextDueAt: retained.nextDueAt,
        }),
        capture.store,
      ),
    )
    expect(capture.projected()).toMatchObject({
      lastSequence: command.sequence,
      lastPass: windowClosedObservation,
    })
  })

  test.each([false, true])(
    'retains a pass only in its existing projection epoch (stored inactive: %s)',
    async (storedInactive) => {
      const retained = status({
        lastPass: windowClosedObservation,
        active: !storedInactive,
        epoch: storedInactive ? command.epoch + 1 : command.epoch,
      })
      const capture = captureProjection(retained)
      await Effect.runPromise(
        projectExecutionControllerState(
          command.controllerKey,
          controllerState({
            active: false,
            epoch: command.epoch + 1,
            nextSequence: command.sequence + 1,
            lastCompletion: completionFrom(retained),
          }),
          capture.store,
        ),
      )
      expect(capture.projected()).toMatchObject({ epoch: command.epoch + 1, lastReceiptHash: retained.lastReceiptHash })
      if (storedInactive) expect(capture.projected()).toHaveProperty('lastPass', windowClosedObservation)
      else expect(capture.projected()).not.toHaveProperty('lastPass')
    },
  )

  test('projects durable deactivation from the last real completion without fabricating another tick', async () => {
    const capture = captureProjection()
    await Effect.runPromise(
      projectExecutionControllerState(
        command.controllerKey,
        controllerState({
          active: false,
          epoch: command.epoch + 1,
          planHash: hash('3'),
          nextSequence: command.sequence + 1,
          lastCompletion: completionFrom(status()),
        }),
        capture.store,
      ),
    )
    expect(capture.projected()).toEqual({
      schemaVersion: 1,
      controllerKey: command.controllerKey,
      planHash: hash('3'),
      active: false,
      epoch: command.epoch + 1,
      nextSequence: command.sequence + 1,
      lastSequence: command.sequence,
      lastOutcome: ExecutionControllerOutcome.Blocked,
      lastReceiptHash: hash('2'),
      completedAt,
    })
  })

  test('fails the Restate step when PostgreSQL has already advanced beyond this completion', async () => {
    const failure = await Effect.runPromise(
      Effect.flip(
        executeNativeExecutionAdvance(
          command,
          driver,
          statusStore(() => ({
            _tag: 'Stale',
            status: status({ lastSequence: command.sequence + 1 }),
          })),
          controllerPlanHash,
        ),
      ),
    )

    expect(failure).toBeInstanceOf(TransientExecutionFailure)
    expect(failure.message).toBe('execution controller status projection did not complete')
  })

  test.each([undefined, { hashes: [hash('a')], complete: true }])(
    'replays a duplicate Restate delivery after an ambiguous commit without another aggregate advance (%j)',
    async (jevObservationReferences) => {
      let advanceCount = 0
      let projectCount = 0
      const persistence: { current: ExecutionControllerStatus | null } = { current: null }
      const retainedObservation = {
        ...windowClosedObservation,
        ...(jevObservationReferences === undefined ? {} : { jevObservationReferences }),
      }
      const replayDriver = {
        ...driver,
        advance: Effect.sync(() => {
          advanceCount += 1
          return { observation: retainedObservation }
        }),
      }
      const uncertainStore: ExecutionControllerStatusStoreShape = {
        read: () => Effect.succeed(persistence.current),
        project: (candidate) =>
          Effect.sync(() => {
            projectCount += 1
            persistence.current = candidate
          }).pipe(
            Effect.andThen(
              Effect.fail(
                new ExecutionControllerStatusStoreError({
                  operation: 'project',
                  failure: 'query',
                  message: 'connection failed after commit',
                }),
              ),
            ),
          ),
      }

      const first = await Effect.runPromise(
        executeNativeExecutionAdvance(command, replayDriver, uncertainStore, controllerPlanHash),
      )
      const replay = await Effect.runPromise(
        executeNativeExecutionAdvance(
          { ...command, issuedAt: '2026-08-13T18:01:00.000Z' },
          replayDriver,
          uncertainStore,
          controllerPlanHash,
        ),
      )

      expect(advanceCount).toBe(1)
      expect(projectCount).toBe(1)
      const committed = persistence.current
      if (committed === null) throw new Error('ambiguous projection did not persist its status')
      if (!executionControllerStatusHasCompletion(committed)) {
        throw new Error('ambiguous completion projection lost its completion evidence')
      }
      expect(committed.lastPass).toEqual({ ...retainedObservation, executionIssuedAt: command.issuedAt })
      expect(replay).toEqual({
        completedAt: committed.completedAt,
        observationSummary: {
          schemaVersion: executionAdvanceObservationSummarySchemaVersion,
          result: 'SUCCESS',
          outcome: 'WINDOW_CLOSED',
          hasHeldPositionEvidence: false,
          hasPositionMarks: false,
        },
        outcome: {
          _tag: committed.lastOutcome,
          receiptHash: committed.lastReceiptHash,
          nextDelayMs: 1,
        },
      })
      expect(first).not.toHaveProperty('exitAdviceDispatches')
      expect(replay).not.toHaveProperty('exitAdviceDispatches')
      expect(first).toEqual(replay)
    },
  )

  test('recovers and replays exact exitAdviceDispatches after committed query error and restart', async () => {
    const winnerDispatch = makeStepDispatchFixture(0)
    let advanceCount = 0
    let projectCount = 0
    const persistence: { current: ExecutionControllerStatus | null } = { current: null }
    const dispatchDriver = {
      ...driver,
      advance: Effect.sync(() => {
        advanceCount += 1
        return { observation: windowClosedObservation, exitAdviceDispatches: [winnerDispatch] }
      }),
    }
    const uncertainStore: ExecutionControllerStatusStoreShape = {
      read: () => Effect.succeed(persistence.current),
      project: (candidate) =>
        Effect.sync(() => {
          projectCount += 1
          persistence.current = candidate
        }).pipe(
          Effect.andThen(
            Effect.fail(
              new ExecutionControllerStatusStoreError({
                operation: 'project',
                failure: 'query',
                message: 'connection failed after commit',
              }),
            ),
          ),
        ),
    }

    const first = await Effect.runPromise(
      executeNativeExecutionAdvance(command, dispatchDriver, uncertainStore, controllerPlanHash),
    )
    const restarted = await Effect.runPromise(
      executeNativeExecutionAdvance(
        { ...command, issuedAt: '2026-08-13T18:01:00.000Z' },
        dispatchDriver,
        uncertainStore,
        controllerPlanHash,
      ),
    )

    expect(advanceCount).toBe(1)
    expect(projectCount).toBe(1)
    expect(persistence.current).not.toBeNull()
    expect(persistence.current).toHaveProperty('lastExitAdviceDispatches', [winnerDispatch])
    expect(first.exitAdviceDispatches).toEqual([winnerDispatch])
    expect(restarted).toEqual(first)
  })

  test('adopts only the persisted winner dispatches on projection race conflict and never replays losing work', async () => {
    const winnerDispatch = makeStepDispatchFixture(0)
    const loserDispatch = makeStepDispatchFixture(1)

    const winnerWithDispatch = status({
      lastReceiptHash: hash('a'),
      lastPass: { ...windowClosedObservation, executionIssuedAt: command.issuedAt },
      lastExitAdviceDispatches: [winnerDispatch],
    })
    let reads = 0
    const winnerStore: ExecutionControllerStatusStoreShape = {
      read: () =>
        Effect.sync(() => {
          reads += 1
          return reads === 1 ? null : winnerWithDispatch
        }),
      project: () =>
        Effect.fail(
          new ExecutionControllerStatusStoreError({
            operation: 'project',
            failure: 'conflict',
            message: 'controller epoch and sequence were reused with different evidence',
          }),
        ),
    }
    const loserDriver = {
      ...driver,
      advance: Effect.succeed({ observation: windowClosedObservation, exitAdviceDispatches: [loserDispatch] }),
    }
    const adoptedWinner = await Effect.runPromise(
      executeNativeExecutionAdvance(command, loserDriver, winnerStore, controllerPlanHash),
    )
    expect(adoptedWinner.exitAdviceDispatches).toEqual([winnerDispatch])

    const winnerWithoutDispatch = status({
      lastReceiptHash: hash('a'),
      lastPass: { ...windowClosedObservation, executionIssuedAt: command.issuedAt },
    })
    let readsNoDispatch = 0
    const noDispatchStore: ExecutionControllerStatusStoreShape = {
      read: () =>
        Effect.sync(() => {
          readsNoDispatch += 1
          return readsNoDispatch === 1 ? null : winnerWithoutDispatch
        }),
      project: () =>
        Effect.fail(
          new ExecutionControllerStatusStoreError({
            operation: 'project',
            failure: 'conflict',
            message: 'controller epoch and sequence were reused with different evidence',
          }),
        ),
    }
    const adoptedNone = await Effect.runPromise(
      executeNativeExecutionAdvance(command, loserDriver, noDispatchStore, controllerPlanHash),
    )
    expect(adoptedNone).not.toHaveProperty('exitAdviceDispatches')
  })

  test('fails closed on stale epoch, stale sequence, or foreign planHash without replaying dispatches', async () => {
    const winnerDispatch = makeStepDispatchFixture(0)
    const cases = [
      status({ epoch: command.epoch + 1, lastExitAdviceDispatches: [winnerDispatch] }),
      status({
        nextSequence: command.sequence + 2,
        lastSequence: command.sequence + 1,
        lastExitAdviceDispatches: [winnerDispatch],
      }),
      status({ planHash: hash('8'), lastExitAdviceDispatches: [winnerDispatch] }),
    ]
    for (const retained of cases) {
      let advanceCount = 0
      const failure = await Effect.runPromise(
        executeNativeExecutionAdvance(
          command,
          {
            ...driver,
            advance: Effect.sync(() => {
              advanceCount += 1
              return { observation: windowClosedObservation, exitAdviceDispatches: [winnerDispatch] }
            }),
          },
          { read: () => Effect.succeed(retained), project: () => Effect.die('must not project') },
          controllerPlanHash,
        ).pipe(Effect.flip),
      )
      expect(failure).toBeInstanceOf(TransientExecutionFailure)
      expect(advanceCount).toBe(0)
    }
  })

  test('projectExecutionControllerState retains lastExitAdviceDispatches only in the same epoch and completion', async () => {
    const winnerDispatch = makeStepDispatchFixture(0)
    const retained = status({
      lastPass: windowClosedObservation,
      lastExitAdviceDispatches: [winnerDispatch],
    })
    if (retained.nextDueAt === undefined) throw new Error('retained projection fixture must contain a next due time')

    const sameEpochCapture = captureProjection(retained, 'Replayed')
    await Effect.runPromise(
      projectExecutionControllerState(
        command.controllerKey,
        controllerState({
          nextSequence: command.sequence + 1,
          lastCompletion: completionFrom(retained),
          nextDueAt: retained.nextDueAt,
        }),
        sameEpochCapture.store,
      ),
    )
    expect(sameEpochCapture.projected()).toMatchObject({
      lastSequence: command.sequence,
      lastPass: windowClosedObservation,
      lastExitAdviceDispatches: [winnerDispatch],
    })

    const nextEpochCapture = captureProjection(retained)
    await Effect.runPromise(
      projectExecutionControllerState(
        command.controllerKey,
        controllerState({
          active: false,
          epoch: command.epoch + 1,
          nextSequence: command.sequence + 1,
          lastCompletion: completionFrom(retained),
        }),
        nextEpochCapture.store,
      ),
    )
    expect(nextEpochCapture.projected()).not.toHaveProperty('lastPass')
    expect(nextEpochCapture.projected()).not.toHaveProperty('lastExitAdviceDispatches')
  })

  test('adopts the persisted winner when a replay loses the same-command projection race', async () => {
    let advanceCount = 0
    let projectCount = 0
    let readCount = 0
    const authoritative = status({
      lastReceiptHash: hash('a'),
      lastPass: { ...windowClosedObservation, executionIssuedAt: command.issuedAt },
    })
    if (authoritative.nextDueAt === undefined) throw new Error('projection-race fixture requires its retained deadline')
    const racingStore: ExecutionControllerStatusStoreShape = {
      read: () =>
        Effect.sync(() => {
          readCount += 1
          return readCount === 1 ? null : authoritative
        }),
      project: () => {
        projectCount += 1
        return Effect.fail(
          new ExecutionControllerStatusStoreError({
            operation: 'project',
            failure: 'conflict',
            message: 'controller epoch and sequence were reused with different evidence',
          }),
        )
      },
    }
    const replayDriver = {
      ...driver,
      advance: Effect.sync(() => {
        advanceCount += 1
        return { observation: windowClosedObservation }
      }),
    }

    const observed = await Effect.runPromise(
      executeNativeExecutionAdvance(
        { ...command, issuedAt: '2026-08-13T18:01:00.000Z' },
        replayDriver,
        racingStore,
        controllerPlanHash,
      ),
    )

    expect(advanceCount).toBe(1)
    expect(projectCount).toBe(1)
    expect(readCount).toBe(2)
    expect(observed).toEqual({
      completedAt: authoritative.completedAt,
      observationSummary: {
        schemaVersion: executionAdvanceObservationSummarySchemaVersion,
        result: 'SUCCESS',
        outcome: 'WINDOW_CLOSED',
        hasHeldPositionEvidence: false,
        hasPositionMarks: false,
      },
      outcome: {
        _tag: authoritative.lastOutcome,
        receiptHash: authoritative.lastReceiptHash,
        nextDelayMs: 30_000,
        nextWakeAt: authoritative.nextDueAt,
      },
    })
  })

  test('fails closed when a projection conflict resolves to a different controller command', async () => {
    let advanceCount = 0
    let readCount = 0
    const conflictingStore: ExecutionControllerStatusStoreShape = {
      read: () =>
        Effect.sync(() => {
          readCount += 1
          return readCount === 1 ? null : status({ planHash: hash('8') })
        }),
      project: () =>
        Effect.fail(
          new ExecutionControllerStatusStoreError({
            operation: 'project',
            failure: 'conflict',
            message: 'controller epoch and sequence were reused with different evidence',
          }),
        ),
    }
    const replayDriver = {
      ...driver,
      advance: Effect.sync(() => {
        advanceCount += 1
      }).pipe(Effect.andThen(driver.advance)),
    }

    const failure = await Effect.runPromise(
      executeNativeExecutionAdvance(command, replayDriver, conflictingStore, controllerPlanHash).pipe(Effect.flip),
    )

    expect(advanceCount).toBe(1)
    expect(readCount).toBe(2)
    expect(failure).toBeInstanceOf(TransientExecutionFailure)
    expect(failure.message).toBe('execution controller status projection did not complete')
  })

  test.each([
    {
      name: 'a retired unbound plan',
      retained: status({
        planHash: hash('0'),
        nextSequence: command.sequence,
        lastSequence: command.sequence - 1,
        lastReceiptHash: hash('1'),
        completedAt: '2026-08-13T17:59:30.000Z',
        nextDueAt: completedAt,
      }),
    },
    { name: 'an ahead reserved-legacy completion', retained: status({ planHash: hash('0') }) },
    { name: 'a same-epoch projection from a different deployment plan', retained: status({ planHash: hash('8') }) },
  ])('rejects $name without advancing execution or changing its projection', async ({ retained }) => {
    let advanceCount = 0
    const capture = captureProjection(retained)
    const failure = await Effect.runPromise(
      executeNativeExecutionAdvance(
        command,
        {
          ...driver,
          advance: Effect.sync(() => {
            advanceCount += 1
            return { observation: windowClosedObservation }
          }),
        },
        capture.store,
        controllerPlanHash,
      ).pipe(Effect.flip),
    )
    expect(failure).toBeInstanceOf(TransientExecutionFailure)
    expect(advanceCount).toBe(0)
    expect(capture.projected()).toBeUndefined()
  })

  test('execution spans retain the native Restate parent across the Effect runtime boundary', async () => {
    const provider = new NodeTracerProvider()
    provider.register()
    const nativeParent = { traceId: 'b'.repeat(32), spanId: 'c'.repeat(16), traceFlags: TraceFlags.SAMPLED }
    let observedTraceId: string | undefined
    let rootParentId: string | undefined
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const tracedDriver = {
              ...driver,
              advance: Effect.gen(function* () {
                const span = yield* Effect.currentSpan.pipe(Effect.orDie)
                observedTraceId = span.traceId
                let parent = span.parent
                while (Option.isSome(parent)) {
                  rootParentId = parent.value.spanId
                  parent = parent.value._tag === 'Span' ? parent.value.parent : Option.none()
                }
                return { observation: windowClosedObservation }
              }).pipe(Effect.withSpan('execution-pass-test')),
            }
            const store = statusStore((candidate) => ({ _tag: 'Applied', status: candidate }))
            const resources = Layer.merge(
              Layer.succeed(ExecutionCycleDriver, tracedDriver),
              Layer.succeed(ExecutionControllerStatusStore, store),
            )
            const managed = yield* ScopedRef.fromAcquire(managedInScope(resources))
            const runner = { runPromise: Effect.runPromise }
            const runtime = makeRecoveringManagedNativeExecutionRuntimeAdapter(
              managed,
              resources,
              ScopedRef.getUnsafe(managed),
              runner,
              controllerPlanHash,
              () => Promise.resolve(),
            )
            yield* Effect.promise(() =>
              context.with(trace.setSpanContext(context.active(), nativeParent), () =>
                runtime.advance(command, new AbortController().signal),
              ),
            )
          }),
        ),
      )
      expect(observedTraceId).toBe(nativeParent.traceId)
      expect(rootParentId).toBe(nativeParent.spanId)
    } finally {
      await provider.shutdown()
      context.disable()
      propagation.disable()
      trace.disable()
    }
  })

  test('interrupts an in-flight execution pass when Restate cancels it', async () => {
    const started = Effect.runSync(Deferred.make<void>())
    let interrupted = 0
    const current = {
      ...driver,
      advance: Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            interrupted += 1
          }),
        ),
      ),
    }
    await withExecutionRuntime(Effect.succeed(current), async (runtime) => {
      const abort = new AbortController()
      const pending = runtime.advance(command, abort.signal).then(
        () => undefined,
        (cause: unknown) => cause,
      )
      await Effect.runPromise(Deferred.await(started))
      abort.abort()
      expect(await pending).toBeDefined()
      expect(interrupted).toBe(1)
    })
    expect(interrupted).toBe(1)
  })

  test('a failed generation replacement retries without using the old driver or reacquiring clients', async () => {
    let acquired = 0
    let released = 0
    let rebind = false
    let calls = 0
    let preparations = 0
    const failure = operationalError({ component: 'database', operation: 'fixture', message: 'unavailable' })
    const current = await Effect.runPromise(
      makeRebindingCycleDriver(
        {
          driver: {
            ...driver,
            advance: Effect.sync(() => {
              calls++
              rebind = true
              return { observation: windowClosedObservation }
            }),
          },
          needsRebind: Effect.sync(() => rebind),
        },
        Effect.gen(function* () {
          preparations++
          if (preparations === 1) return yield* failure
          return { driver, needsRebind: Effect.succeed(false) }
        }),
      ),
    )
    const prepare = Effect.acquireRelease(
      Effect.sync(() => {
        acquired++
        return current
      }),
      () =>
        Effect.sync(() => {
          released++
        }),
    )
    await withExecutionRuntime(prepare, async (runtime) => {
      await runtime.advance(command, new AbortController().signal)
      const next = { ...command, sequence: command.sequence + 1 }
      const failed = await runtime.advance(next, new AbortController().signal).then(
        () => undefined,
        (error: unknown) => error,
      )
      expect(failed).toBeInstanceOf(TransientExecutionFailure)
      expect(calls).toBe(1)
      await runtime.advance(next, new AbortController().signal)
      expect(calls).toBe(1)
      expect(preparations).toBe(2)
      expect(acquired).toBe(1)
      expect(released).toBe(0)
    })
    expect(released).toBe(1)
  })

  test('AbortSignal cancellation does not dispose or rebuild a healthy ManagedRuntime', async () => {
    let acquired = 0
    let released = 0
    let blockNextAdvance = false
    const advanceStarted = Effect.runSync(Deferred.make<void>())
    const blockingDriver: typeof driver = {
      ...driver,
      advance: Effect.suspend(() =>
        blockNextAdvance
          ? Deferred.succeed(advanceStarted, undefined).pipe(Effect.andThen(Effect.never))
          : driver.advance,
      ),
    }
    const prepare = Effect.acquireRelease(
      Effect.sync(() => {
        acquired += 1
        return blockingDriver
      }),
      () =>
        Effect.sync(() => {
          released += 1
        }),
    )
    await withExecutionRuntime(prepare, async (runtime) => {
      // First warm the runtime
      await runtime.advance(command, new AbortController().signal)
      expect(acquired).toBe(1)
      expect(released).toBe(0)

      // 1. Pre-aborted signal rejects without disposing the runtime
      const aborted = new AbortController()
      aborted.abort()
      const preAborted = await runtime.advance({ ...command, sequence: command.sequence + 1 }, aborted.signal).then(
        () => undefined,
        (cause: unknown) => cause,
      )
      expect(preAborted).toBeDefined()
      expect(acquired).toBe(1)
      expect(released).toBe(0)

      // 2. Mid-flight AbortSignal interrupts the in-flight fiber without disposing the runtime
      blockNextAdvance = true
      const inFlight = new AbortController()
      const pending = runtime.advance({ ...command, sequence: command.sequence + 2 }, inFlight.signal).then(
        () => undefined,
        (cause: unknown) => cause,
      )
      await Effect.runPromise(Deferred.await(advanceStarted))
      inFlight.abort()
      const midFlightAborted = await pending
      expect(midFlightAborted).toBeDefined()
      expect(acquired).toBe(1)
      expect(released).toBe(0)

      // Subsequent normal call reuses the exact same healthy ManagedRuntime
      blockNextAdvance = false
      await runtime.advance({ ...command, sequence: command.sequence + 3 }, new AbortController().signal)
      expect(acquired).toBe(1)
      expect(released).toBe(0)
    })
    expect(released).toBe(1)
  })

  test('concurrent initialization failures serialize replacement and never dispose a freshly rebuilt healthy runtime', async () => {
    let acquired = 0
    let released = 0
    const firstFailed = Effect.runSync(Deferred.make<void>())
    const allowFirstFail = Effect.runSync(Deferred.make<void>())
    const failure = new Error('transient init failure')
    const executionResources = Layer.merge(
      Layer.effect(
        ExecutionCycleDriver,
        Effect.acquireRelease(
          Effect.sync(() => {
            acquired += 1
            return acquired
          }),
          () =>
            Effect.sync(() => {
              released += 1
            }),
        ).pipe(
          Effect.flatMap((attempt) =>
            attempt === 1
              ? Deferred.succeed(firstFailed, undefined).pipe(
                  Effect.andThen(Deferred.await(allowFirstFail)),
                  Effect.andThen(Effect.fail(failure)),
                )
              : Effect.succeed(driver),
          ),
        ),
      ),
      appliedStatusLayer,
    )
    const hostRunner = {
      runPromise: <A, E>(effect: Effect.Effect<A, E>, options?: { readonly signal?: AbortSignal }) =>
        Effect.runPromise(effect, options),
    }

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const managed = yield* ScopedRef.fromAcquire(managedInScope(executionResources))
          const projectionManaged = yield* managedInScope(appliedStatusLayer)
          const runtime = makeRecoveringManagedNativeExecutionRuntimeAdapter(
            managed,
            executionResources,
            projectionManaged,
            hostRunner,
            controllerPlanHash,
            () => Promise.resolve(),
          )
          // Launch two concurrent advances that both grab the initial failing runtime
          const first = runtime.advance(command, new AbortController().signal).then(
            () => undefined,
            (cause: unknown) => cause,
          )
          const second = runtime
            .advance({ ...command, sequence: command.sequence + 1 }, new AbortController().signal)
            .then(
              () => undefined,
              (cause: unknown) => cause,
            )
          yield* Deferred.await(firstFailed)
          yield* Deferred.succeed(allowFirstFail, undefined)
          const [e1, e2] = yield* Effect.promise(() => Promise.all([first, second]))
          expect(e1).toBe(failure)
          expect(e2).toBe(failure)
          // Only ONE replacement happened; healthy runtime #2 was NOT disposed by the second failure!
          const third = yield* Effect.promise(() =>
            runtime.advance({ ...command, sequence: command.sequence + 2 }, new AbortController().signal),
          )
          expect(third.outcome._tag).toBe(ExecutionControllerOutcome.Waiting)
          expect(acquired).toBe(2)
          expect(released).toBe(1)
        }),
      ),
    )
    expect(released).toBe(2)
  })

  test('bindRecoveryFirstCycleDriver propagates dynamic nextDelayMs across rebinds', async () => {
    let rebind = false
    const rebinding = await Effect.runPromise(
      makeRebindingCycleDriver(
        {
          driver: {
            advance: Effect.sync(() => {
              rebind = true
              return { observation: windowClosedObservation }
            }),
            timeoutMs: 30_000,
            onTimeout: (error) => Effect.fail(error),
            nextDelayMs: 30_000,
          },
          needsRebind: Effect.sync(() => rebind),
        },
        Effect.succeed({
          driver: {
            advance: Effect.succeed({ observation: windowClosedObservation }),
            timeoutMs: 30_000,
            onTimeout: (error) => Effect.fail(error),
            nextDelayMs: 4_000,
          },
          needsRebind: Effect.succeed(false),
        }),
      ),
    )
    const bound = await Effect.runPromise(bindPendingDriver(rebinding, Effect.succeed([])))
    expect(bound.nextDelayMs).toBe(30_000)
    await Effect.runPromise(bound.advance)
    await Effect.runPromise(bound.advance)
    expect(bound.nextDelayMs).toBe(4_000)
  })
})
