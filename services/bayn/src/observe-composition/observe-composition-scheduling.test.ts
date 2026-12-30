import * as executionCycleModule from './execution-cycle'
import { atTestTime } from '../effect-test-support'
import {
  cycleStoreFixture,
  noProtection,
  withFixtureCycleStore,
  withFixtureIntentStore,
  withFixtureMutationStore,
} from '../testing/execution-stores.test-support'
import { strictParseOptions } from '../schemas'
import { CandidateObservationStore } from './candidate-observation'
import { expect, spyOn, test } from 'bun:test'
import { Cause, Clock, Deferred, Effect, Exit, Fiber, Option, Result, Semaphore, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import type { AutonomousCyclePassObservation } from '../runtime-state'
import {
  prepareObserveDecisionReads,
  readObserveDecisionFacts,
  boundedReconciliationPass,
  decisionBuildError,
} from './decision-builder'
import type { CycleDecisionDocument } from '../shadow-decision-contract'
import { CycleDecisionBuildError, CycleRunnerError } from '../cycle/runner/model'
import { runAutonomousCyclePass } from '../cycle/runner/program'
import { runRestateAdvanceWithinTimeout } from './recovery-driver'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { mutationDecisionInput, runRecoveryFirstCyclePass } from './execution-cycle'
import { BrokerRead } from '../broker/alpaca/model'
import { BrokerReadError, BrokerReadErrorKind } from '../broker/alpaca/failures'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import { CycleState, AutonomousCycleSchema } from '../cycle/model'
import { CycleStore, CycleStoreError, type CycleStoreShape } from '../cycle/store/model'
import { ReconciliationStoreError } from '../db/reconciliation'
import {
  BrokerEventStore,
  AuthorityGenerationStore,
  ExecutionStoreError,
  AuthorityRestrictionStore,
  FillAccountingStore,
  ReconciliationStore,
  ValuationStore,
  type AuthorityRestrictionStoreShape,
  type ReconciliationStoreShape,
} from '../db/execution-store/contract'
import { retryableOperationalError } from '../errors'
import { executionControllerSuccessorSchedule } from '../execution/controller'
import { ExecutionControllerOutcome } from '../execution/controller-status'
import { MutationEventType, type MutationEvent } from '../execution/mutations/model'
import { WriterFence, WriterFenceError } from '../execution/writer-fence'
import { canonicalHashV1Result } from '../hash'
import { unusedEntryExpiresAt } from '../cycle/entry-admission'
import { Authority, IntentState, TerminalOutcome } from '../execution/contracts'
import { utcInstantFromEpochMillis } from '../time'
import {
  accountId,
  decodeFixtureCycle,
  reconciledAt,
  evaluatedAt,
  type ExecutionStores,
  withExecutionStores,
  withEmptyCandidateObservations,
  provideJevTestServices,
  calendarMaterial,
  calendar,
  cycle,
  calendarRead,
  makeExactReconciliationServices,
  reconciliationProjectionFixture,
  sandboxExecutionProgram,
  executionLifecycleFixture,
  fixtureRecoveryDriver,
  reconciliationResultAt,
  storedIntent,
} from './observe-composition-harness.test-support'

test.each(['discovery', 'calendar-reuse', 'pending', 'not-ready', 'activation-expired', 'stalled'] as const)(
  'advances %s cycle admission in one bounded recovery pass',
  async (kind) => {
    const fixture = await executionLifecycleFixture()
    const services = makeExactReconciliationServices(Authority.Execution)
    let stored =
      kind === 'discovery' || kind === 'calendar-reuse'
        ? undefined
        : decodeFixtureCycle({ ...cycle, state: CycleState.Pending, stateVersion: 2 })
    let bound: CycleDecisionDocument | undefined
    let unfinishedReads = 0
    const calendarQueries: unknown[] = []
    const operations: string[] = []
    const store: CycleStoreShape = cycleStoreFixture({
      readOldestUnfinished: () =>
        Effect.sync(() => {
          unfinishedReads += 1
          return Option.fromUndefinedOr(stored)
        }),
      readAuthoritySlot: () => Effect.succeed(Option.none()),
      acquire: (acquired, at) =>
        Effect.sync(() => {
          operations.push('acquire')
          expect(acquired.identity.cycleId).toBe(cycle.identity.cycleId)
          stored = decodeFixtureCycle({
            ...acquired,
            state: CycleState.Pending,
            bindings: {},
            stateVersion: 1,
            createdAt: at,
            updatedAt: at,
          })
          return { cycle: stored, created: true }
        }),
      activate: (_id, at) =>
        Effect.gen(function* () {
          operations.push('activate')
          if (stored === undefined) throw new Error('activation requires its acquired cycle')
          stored = yield* Schema.decodeUnknownEffect(
            AutonomousCycleSchema,
            strictParseOptions,
          )({
            ...stored,
            state: kind === 'stalled' ? CycleState.Pending : CycleState.Active,
            stateVersion: stored.stateVersion + 1,
            updatedAt: at,
          }).pipe(Effect.orDie)
          if (kind === 'activation-expired') yield* TestClock.setTime(Date.parse(cycle.window.submissionCutoffAt))
          return { cycle: stored, changed: true }
        }),
      bindDecision: (_id, document, at) =>
        Effect.gen(function* () {
          operations.push('bind')
          if (stored === undefined) throw new Error('binding requires its active cycle')
          bound = document
          stored = yield* Schema.decodeUnknownEffect(
            AutonomousCycleSchema,
            strictParseOptions,
          )({
            ...stored,
            bindings: { snapshotId: document.bindings.snapshotId, decisionHash: document.contentHash },
            stateVersion: stored.stateVersion + 1,
            updatedAt: at,
          }).pipe(Effect.orDie)
          return { cycle: stored, changed: true }
        }),
      readDecisionDocument: () =>
        Effect.sync(() => {
          operations.push('read-bound')
          return Option.fromUndefinedOr(bound)
        }),
      block: (_id, reason, at) =>
        Effect.gen(function* () {
          operations.push('block')
          if (stored === undefined) throw new Error('blocking requires its current cycle')
          stored = yield* Schema.decodeUnknownEffect(
            AutonomousCycleSchema,
            strictParseOptions,
          )({
            ...stored,
            state: CycleState.Blocked,
            terminalReason: reason,
            stateVersion: stored.stateVersion + 1,
            updatedAt: at,
            terminalAt: at,
          }).pipe(Effect.orDie)
          return { cycle: stored, changed: true }
        }),
    })
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(
          Date.parse(evaluatedAt) + (kind === 'discovery' || kind === 'calendar-reuse' ? 60_000 : 0),
        )
        const pass = runRecoveryFirstCyclePass(
          fixture.input,
          fixture.policy,
          {
            cycleBindingId: cycle.identity.qualificationRunId,
            accountId,
            strategyName: 'jev',
            strategyProtocolHash: fixture.preparation.strategyProtocolHash,
            executionPolicy: fixture.preparation.executionPolicy,
            nextEntryWindowReadiness: () => Effect.succeed(Option.none()),
            buildDecision: (currentCycle) =>
              Effect.gen(function* () {
                operations.push('build')
                if (kind === 'calendar-reuse') {
                  const observedAt = new Date(yield* Clock.currentTimeMillis).toISOString()
                  const input = mutationDecisionInput(
                    fixture.input,
                    fixture.preparation,
                    fixture.policy,
                    currentCycle,
                    Effect.succeed(reconciliationResultAt(observedAt)),
                  )
                  const prepared = yield* Effect.fromResult(prepareObserveDecisionReads(input)).pipe(Effect.orDie)
                  yield* readObserveDecisionFacts(input, prepared, Authority.Execution).pipe(Effect.orDie)
                }
                return yield* kind === 'not-ready' || kind === 'calendar-reuse'
                  ? Effect.fail(
                      new CycleDecisionBuildError({
                        failure: 'not-ready',
                        message: 'incomplete market window',
                        readiness: {
                          reason: DecisionReadinessReason.SnapshotCoverage,
                          message: 'incomplete market window',
                        },
                      }),
                    )
                  : Effect.succeed(fixture.document)
              }),
            buildDecisionEvidence: () =>
              Effect.sync(() => {
                operations.push('verify')
                return {}
              }),
          },
          {
            read: Effect.succeed(reconciliationResultAt(evaluatedAt)),
            refresh: Effect.succeed(reconciliationResultAt(evaluatedAt)),
          },
          { _tag: 'Mutation', executionProgram: fixture.input.executionProgram },
        )
        const result = yield* Effect.exit(pass)
        if (kind === 'calendar-reuse') {
          expect(calendarQueries).toHaveLength(1)
          expect(yield* Effect.exit(pass)).toMatchObject({ _tag: 'Success' })
          expect(calendarQueries).toHaveLength(2)
        }
        return result
      }).pipe(
        Effect.provideService(CycleStore, store),
        Effect.provideService(BrokerRead, {
          ...services.brokerRead,
          marketCalendar: (query) =>
            calendarRead(calendarQueries)(query).pipe(
              Effect.map((read) => {
                const material = {
                  ...calendarMaterial,
                  requestedRange: { ...query },
                  sessions: calendar.sessions.filter(
                    (session) => query.start <= session.date && session.date <= query.end,
                  ),
                  providerSessions: calendar.providerSessions.filter(
                    (session) => query.start <= session.date && session.date <= query.end,
                  ),
                }
                return {
                  ...read,
                  value: { ...material, normalizedResponseHash: Result.getOrThrow(canonicalHashV1Result(material)) },
                }
              }),
            ),
        }),
        withFixtureIntentStore({
          ...noProtection,
          read: (id) =>
            Effect.succeed(
              Option.fromUndefinedOr(fixture.intents.find((intent) => intent.intentId === id)).pipe(
                Option.map((intent) => {
                  const decision = fixture.document.deltaRisk[fixture.intents.indexOf(intent)]?.evaluation.decision
                  if (decision === undefined) throw new Error('fixture intent lacks its risk decision')
                  const record = storedIntent(intent, IntentState.Terminal, evaluatedAt, TerminalOutcome.Filled)
                  return { ...record, intent: { ...record.intent, riskDecisionId: decision.decisionId }, decision }
                }),
              ),
            ),
        }),
        withFixtureMutationStore({
          latest: () => Effect.as(Effect.void, undefined),
        }),
        withExecutionStores(services.executionStore),
        Effect.provideService(WriterFence, services.writerFence),
        withEmptyCandidateObservations,
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(unfinishedReads).toBe(kind === 'calendar-reuse' ? 2 : 1)
    if (kind === 'stalled') {
      expect(Exit.isFailure(result)).toBe(true)
      expect(operations).toEqual(['activate', 'activate'])
    } else {
      if (Exit.isFailure(result)) throw new Error(Cause.pretty(result.cause))
      expect(result.value).toMatchObject({
        outcome: 'RECOVERED',
        action: kind === 'activation-expired' ? 'BLOCKED' : 'WAITING',
      })
      expect(operations).toEqual(
        kind === 'calendar-reuse'
          ? ['acquire', 'activate', 'build', 'build']
          : kind === 'not-ready'
            ? ['activate', 'build']
            : kind === 'activation-expired'
              ? ['activate', 'block']
              : [...(kind === 'discovery' ? ['acquire'] : []), 'activate', 'build', 'verify', 'bind', 'read-bound'],
      )
    }
  },
)

test.each(['verified', 'empty', 'contract', 'not-ready'] as const)(
  'decision evidence %s result is required before durable binding',
  async (kind) => {
    const fixture = await executionLifecycleFixture()
    const services = makeExactReconciliationServices(Authority.Execution)
    const operations: string[] = []
    const evidence = kind === 'empty' ? {} : { streamingSnapshotReferences: [] }
    const failure = new CycleDecisionBuildError({
      failure: kind === 'not-ready' ? 'not-ready' : 'contract',
      message: 'canonical market evidence unavailable',
    })
    const store: CycleStoreShape = cycleStoreFixture({
      bindDecision: (_id, document, _at, verified) =>
        Effect.sync(() => {
          operations.push('bind')
          expect(document).toBe(fixture.document)
          expect(verified).toBe(evidence)
          return { cycle, changed: true }
        }),
    })
    const result = await Effect.runPromise(
      atTestTime(Date.parse(evaluatedAt), () =>
        Effect.exit(
          runAutonomousCyclePass(
            {
              cycleBindingId: cycle.identity.qualificationRunId,
              accountId,
              strategyName: 'jev',
              strategyProtocolHash: fixture.preparation.strategyProtocolHash,
              executionPolicy: fixture.preparation.executionPolicy,
              nextEntryWindowReadiness: () => Effect.succeed(Option.none()),
              buildDecision: () =>
                Effect.sync(() => {
                  operations.push('build')
                  return fixture.document
                }),
              buildDecisionEvidence: (document) =>
                Effect.suspend(() => {
                  operations.push('verify')
                  expect(document).toBe(fixture.document)
                  return kind === 'contract' || kind === 'not-ready' ? Effect.fail(failure) : Effect.succeed(evidence)
                }),
            },
            cycle,
          ),
        ),
      ).pipe(
        Effect.provideService(BrokerRead, services.brokerRead),
        Effect.provideService(CycleStore, store),
        Effect.provide(TestClock.layer()),
      ),
    )
    if (kind === 'contract' || kind === 'not-ready') {
      expect(operations).toEqual(['build', 'verify'])
      if (Exit.isSuccess(result)) throw new Error('failed evidence must not bind a decision')
      expect(Cause.findErrorOption(result.cause)).toEqual(
        Option.some(
          new CycleRunnerError({
            operation: 'build-decision',
            failure: 'contract',
            message: failure.message,
            cause: failure,
          }),
        ),
      )
    } else {
      expect(operations).toEqual(['build', 'verify', 'bind'])
      if (Exit.isFailure(result)) throw new Error(Cause.pretty(result.cause))
      expect(result.value).toMatchObject({ outcome: 'RECOVERED', action: 'BOUND_DECISION' })
    }
  },
)

test('reconciliation cancels a slow broker read before the aggregate pass deadline', async () => {
  const services = makeExactReconciliationServices(Authority.Execution)
  const store = services.executionStore
  let cancelled = false
  const error = await Effect.runPromise(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>()
      const account = Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.ensuring(
          Effect.sync(() => {
            cancelled = true
          }),
        ),
      )
      const attempt = yield* Effect.flip(boundedReconciliationPass(3_000)).pipe(
        Effect.provideService(BrokerRead, { ...services.brokerRead, account }),
        Effect.forkChild({ startImmediately: true }),
      )
      yield* Deferred.await(entered)
      yield* TestClock.adjust(999)
      expect(attempt.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust(1)
      return yield* Fiber.join(attempt)
    }).pipe(
      withExecutionStores(store),
      Effect.provideService(WriterFence, services.writerFence),
      withEmptyCandidateObservations,
      provideJevTestServices,
      Effect.provide(TestClock.layer()),
    ),
  )
  expect(cancelled).toBe(true)
  expect(error).toMatchObject({
    _tag: 'BrokerReadError',
    kind: BrokerReadErrorKind.Timeout,
    operation: 'account',
    retryable: true,
  })
})

test.each(['preflight', 'cycle'] as const)(
  'a generation deadline during %s retains its safety classification and cancels the stalled work',
  async (phase) => {
    const fixture = await executionLifecycleFixture()
    const services = makeExactReconciliationServices(Authority.Execution)
    let restrictions = 0
    let reconciliations = 0
    let cycleReads = 0
    let interrupted = 0
    const forbidden = () => Effect.die('deadline must not reach a decision or broker mutation')
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(reconciledAt))
        const entered = yield* Deferred.make<void>()
        const stall = Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              interrupted += 1
            }),
          ),
        )
        const executionStore = {
          ...services.executionStore,
          reconcile: (accountId, snapshot) =>
            Effect.suspend(() => {
              reconciliations += 1
              return phase === 'preflight' && reconciliations === 1
                ? stall
                : services.executionStore.reconcile(accountId, snapshot)
            }),
          restrictAuthority: () =>
            Effect.sync(() => {
              restrictions += 1
            }),
        } satisfies ReconciliationStoreShape & AuthorityRestrictionStoreShape
        const cycleStore: CycleStoreShape = cycleStoreFixture({
          readOldestUnfinished: () =>
            Effect.suspend(() => {
              cycleReads += 1
              return phase === 'cycle'
                ? stall
                : cycleReads === 1
                  ? Effect.succeed(Option.none())
                  : Effect.fail(
                      new CycleStoreError({
                        operation: 'read-oldest-unfinished',
                        failure: 'query',
                        persistenceFailure: 'connectivity',
                        message: 'retry reached a fresh cycle read',
                      }),
                    )
            }),
        })
        return yield* Effect.gen(function* () {
          const driver = yield* fixtureRecoveryDriver(fixture, forbidden, {
            input: { ...fixture.input, reconciliationPassTimeoutMs: 100, reconciliationIntervalMs: 100 },
          })
          const permit = yield* Semaphore.make(1)
          const first = yield* runRestateAdvanceWithinTimeout(
            permit,
            driver.advance,
            99,
            driver.onTimeout,
            'bayn.execution.generation-pass',
          ).pipe(Effect.forkChild({ startImmediately: true }))
          yield* Deferred.await(entered)
          yield* TestClock.adjust(100)
          const advanced = yield* Fiber.join(first)
          expect(advanced.observation).toMatchObject({
            result: 'FAILURE',
            operation: phase === 'preflight' ? 'reconcile' : 'run-cycle-pass',
          })
          expect(interrupted).toBe(1)
          expect(restrictions).toBe(phase === 'preflight' ? 0 : 1)
          if (phase === 'preflight') {
            const retry = yield* driver.advance
            expect(retry.observation).toMatchObject({ result: 'FAILURE', operation: 'read-oldest-unfinished' })
            expect(reconciliations).toBe(1)
            expect(cycleReads).toBe(2)
            expect(restrictions).toBe(0)
          }
        }).pipe(
          Effect.provideService(CycleStore, cycleStore),
          withExecutionStores(executionStore),
          Effect.provideService(WriterFence, services.writerFence),
          withFixtureIntentStore(noProtection),
          withFixtureMutationStore(),
          Effect.provideService(CandidateObservationStore, { record: forbidden, latestJevWindowEnd: forbidden }),
          provideJevTestServices,
        )
      }).pipe(Effect.provideService(BrokerRead, services.brokerRead), Effect.provide(TestClock.layer())),
    )
  },
)

test.each(['confirmed', 'failed', 'restart', 'native-protection'] as const)(
  'accepted cancellation continuation preserves reconciliation and failure boundaries: %s',
  async (scenario) => {
    const fixture = await executionLifecycleFixture()
    const services = makeExactReconciliationServices(Authority.Execution)
    const forbidden = () => Effect.die(new Error('cancellation confirmation must not submit, cancel or acquire'))
    const intentId = 'a'.repeat(64)
    const accepted: MutationEvent = {
      schemaVersion: 'bayn.paper-mutation-event.v1',
      eventId: 'b'.repeat(64),
      mutationId: 'c'.repeat(64),
      requestHash: 'd'.repeat(64),
      intentId,
      sequence: 2,
      operation: MutationOperation.Cancel,
      eventType: MutationEventType.CancelAccepted,
      consistencyDelayMs: 1_000,
      brokerOrderId: 'cancel-confirmation-order',
      occurredAt: evaluatedAt,
    }
    let pending = false
    let confirmed = false
    let passes = 0
    const order: string[] = []
    const pass = spyOn(executionCycleModule, 'runRecoveryFirstCyclePass').mockImplementation(() =>
      Effect.sync(() => {
        passes += 1
        if (passes === 1) {
          pending = true
          return {
            _tag: 'PostMutationReconciliation' as const,
            cycle,
            delayMs: 1_000,
            observedAt: evaluatedAt,
            cancellationConfirmationIntentId: scenario === 'native-protection' ? undefined : intentId,
            logContext: {
              cycleId: cycle.identity.cycleId,
              intentId,
              mutationAction: 'CANCEL' as const,
              mutationPhase: 'ENTRY' as const,
            },
          }
        }
        order.push('cycle')
        return {
          outcome: 'RECOVERED' as const,
          action: 'WAITING' as const,
          waitReason: 'JEV_POSITION_HELD' as const,
          observedAt: evaluatedAt,
          cycle,
        }
      }),
    )
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(evaluatedAt))
          const makeDriver = () =>
            fixtureRecoveryDriver(fixture, forbidden, {
              capability: {
                _tag: 'Mutation',
                executionProgram: {
                  ...sandboxExecutionProgram(),
                  submit: forbidden,
                  cancel: forbidden,
                  recover: (id, operation) =>
                    Effect.sync(() => {
                      expect(id).toBe(intentId)
                      expect(operation).toBe(MutationOperation.Cancel)
                      order.push('confirm')
                      confirmed = scenario !== 'failed'
                      return {
                        ...accepted,
                        eventId: 'e'.repeat(64),
                        sequence: 3,
                        eventType:
                          scenario === 'failed' ? MutationEventType.RecoveryUnknown : MutationEventType.RecoveryFound,
                      }
                    }),
                },
              },
            })
          let driver = yield* makeDriver()
          yield* driver.advance
          if (scenario === 'restart') driver = yield* makeDriver()
          if (scenario === 'restart' || scenario === 'native-protection') {
            yield* TestClock.adjust(1_000)
            const result = yield* driver.advance
            expect(result.observation.result === 'SUCCESS' && result.observation.waitReason).toBe(
              'BROKER_OBSERVATION_PENDING',
            )
            expect(order).toContain('blocked-preflight')
            expect(order).not.toContain('confirm')
            expect(passes).toBe(1)
            return
          }
          yield* TestClock.adjust(999)
          const early = yield* driver.advance
          expect(early.nextDelayMs).toBe(1)
          expect(early.observation.result === 'SUCCESS' && early.observation.waitReason).toBe(
            'MUTATION_RECOVERY_BACKOFF',
          )
          expect(order).toEqual([])
          yield* TestClock.adjust(1)
          const result = yield* driver.advance
          if (scenario === 'failed') {
            expect(result.observation.result).not.toBe('SUCCESS')
            expect(order).toEqual(['confirm', 'restrict'])
            expect(passes).toBe(1)
            // Failed confirmation must preserve cancellationContinuation for the next pass!
            confirmed = true
            const retryResult = yield* driver.advance
            expect(retryResult.observation.result).not.toBe('SUCCESS')
            expect(order).toEqual(['confirm', 'restrict', 'confirm', 'restrict'])
            return
          }
          expect(result.observation.result).toBe('SUCCESS')
          expect(order[0]).toBe('confirm')
          expect(order).toContain('reconcile')
          expect(order.at(-1)).toBe('cycle')
          expect(passes).toBe(2)
        }).pipe(
          Effect.provideService(BrokerRead, {
            ...services.brokerRead,
            account: Effect.suspend(() => {
              if (pending) {
                order.push(confirmed ? 'reconcile' : 'blocked-preflight')
                if (!confirmed)
                  return Effect.fail(
                    new BrokerReadError({
                      operation: 'preflight',
                      kind: BrokerReadErrorKind.ObservationPending,
                      retryable: true,
                      message: 'accepted cancellation has not been confirmed',
                    }),
                  )
              }
              return services.brokerRead.account
            }),
          }),
          withFixtureCycleStore({
            readOldestUnfinished: () => Effect.succeed(Option.none()),
          }),
          Effect.provideService(BrokerEventStore, services.executionStore),
          Effect.provideService(FillAccountingStore, services.executionStore),
          Effect.provideService(ValuationStore, services.executionStore),
          Effect.provideService(ReconciliationStore, services.executionStore),
          Effect.provideService(AuthorityGenerationStore, services.executionStore),
          Effect.provideService(AuthorityRestrictionStore, {
            ...services.executionStore,
            restrictAuthority: () =>
              Effect.sync(() => order.push('restrict')).pipe(
                Effect.andThen(services.executionStore.readAuthorityState),
              ),
          }),
          Effect.provideService(WriterFence, services.writerFence),
          withFixtureIntentStore(),
          withFixtureMutationStore({
            latest: (_id, operation) => Effect.succeed(operation === MutationOperation.Cancel ? accepted : undefined),
          }),
          Effect.provideService(CandidateObservationStore, { record: forbidden, latestJevWindowEnd: forbidden }),
          provideJevTestServices,
          Effect.provide(TestClock.layer()),
        ),
      )
    } finally {
      pass.mockRestore()
    }
  },
)

test.each([
  {
    name: 'read-only terminal RECOVER_SUBMIT skips broker refresh while scheduling immediate local reconciliation',
    brokerRefreshRequired: false as const,
    delayMs: 1,
    expectedWaitReason: 'MUTATION_RECOVERY_BACKOFF' as const,
  },
  {
    name: 'ordinary post-mutation reconciliation retains POST_MUTATION_RECONCILIATION refresh and consistency delay',
    brokerRefreshRequired: undefined,
    delayMs: 1_000,
    expectedWaitReason: 'POST_MUTATION_RECONCILIATION' as const,
  },
])('$name', async ({ brokerRefreshRequired, delayMs, expectedWaitReason }) => {
  const fixture = await executionLifecycleFixture()
  const services = makeExactReconciliationServices(Authority.Execution)
  const forbidden = () => Effect.die(new Error('reconciliation scheduling test must not call cycle builders'))
  const pass = spyOn(executionCycleModule, 'runRecoveryFirstCyclePass').mockImplementation(() =>
    Effect.succeed({
      _tag: 'PostMutationReconciliation' as const,
      cycle,
      delayMs,
      observedAt: evaluatedAt,
      ...(brokerRefreshRequired === false ? { brokerRefreshRequired: false as const } : {}),
      logContext: {
        cycleId: cycle.identity.cycleId,
        intentId: 'a'.repeat(64),
        mutationAction: 'RECOVER_SUBMIT' as const,
        mutationPhase: 'ENTRY' as const,
      },
    }),
  )
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(evaluatedAt))
        const driver = yield* fixtureRecoveryDriver(fixture, forbidden)
        const result = yield* driver.advance
        expect(result.observation.result === 'SUCCESS' && result.observation.waitReason).toBe(expectedWaitReason)
        expect(result.nextDelayMs).toBe(delayMs)
      }).pipe(
        Effect.provideService(BrokerRead, services.brokerRead),
        withFixtureCycleStore({ readOldestUnfinished: () => Effect.succeed(Option.none()) }),
        withExecutionStores(services.executionStore),
        Effect.provideService(WriterFence, services.writerFence),
        withFixtureIntentStore(),
        withFixtureMutationStore(),
        Effect.provideService(CandidateObservationStore, { record: forbidden, latestJevWindowEnd: forbidden }),
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )
  } finally {
    pass.mockRestore()
  }
})

test.each([
  { phase: 'CLOSE' as const, marked: true, kind: BrokerReadErrorKind.Timeout, closeMs: 60_000, fast: true },
  { phase: 'CLOSE' as const, marked: true, kind: BrokerReadErrorKind.Timeout, closeMs: 2_500, fast: true },
  {
    phase: 'CLOSE' as const,
    marked: true,
    kind: BrokerReadErrorKind.Timeout,
    closeMs: 60_000,
    fast: true,
    preserveOnUnrelatedError: true,
  },
  { phase: 'ENTRY' as const, marked: true, kind: BrokerReadErrorKind.Timeout, closeMs: 60_000, fast: false },
  { phase: 'CLOSE' as const, marked: false, kind: BrokerReadErrorKind.Timeout, closeMs: 60_000, fast: false },
  { phase: 'CLOSE' as const, marked: true, kind: BrokerReadErrorKind.Authentication, closeMs: 60_000, fast: false },
  { phase: 'CLOSE' as const, marked: true, kind: BrokerReadErrorKind.Timeout, closeMs: 0, fast: false },
])('post-exit missing-cut retry preserves failure and guards: $phase/$marked/$kind/$closeMs', async (scenario) => {
  const fixture = await executionLifecycleFixture()
  const services = makeExactReconciliationServices(Authority.Execution)
  const forbidden = () => Effect.die(new Error('missing broker evidence cannot mutate or acquire a cycle'))
  const exitCycle = {
    ...cycle,
    window: { ...cycle.window, executionCloseAt: new Date(Date.parse(evaluatedAt) + scenario.closeMs).toISOString() },
  }
  let unavailable = false
  let errorKind = scenario.kind
  let errorMarked = scenario.marked
  let reads = 0
  let cyclePasses = 0
  const pass = spyOn(executionCycleModule, 'runRecoveryFirstCyclePass').mockImplementation(() =>
    Effect.sync(() => {
      cyclePasses += 1
      return cyclePasses === 1
        ? {
            _tag: 'PostMutationReconciliation' as const,
            cycle: exitCycle,
            delayMs: 1_000,
            observedAt: evaluatedAt,
            logContext: {
              cycleId: cycle.identity.cycleId,
              intentId: 'a'.repeat(64),
              mutationAction: 'CANCEL' as const,
              mutationPhase: scenario.phase,
            },
          }
        : {
            outcome: 'RECOVERED' as const,
            action: 'WAITING' as const,
            waitReason: 'JEV_POSITION_HELD' as const,
            observedAt: evaluatedAt,
            cycle: exitCycle,
          }
    }),
  )
  const cycleStore: CycleStoreShape = cycleStoreFixture({
    readOldestUnfinished: () => Effect.succeed(Option.none()),
  })
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(evaluatedAt))
        const makeDriver = fixtureRecoveryDriver(fixture, forbidden)
        const driver = yield* makeDriver
        yield* driver.advance
        expect(cyclePasses).toBe(1)
        unavailable = true
        yield* TestClock.adjust(1_000)
        const missing = yield* driver.advance
        expect(missing.observation).toMatchObject({ result: 'FAILURE', operation: 'reconcile' })
        expect(missing.nextDelayMs).toBe(scenario.fast ? 1_000 : 30_000)
        expect(cyclePasses).toBe(1)
        if (scenario.fast) {
          const previousReads = reads
          yield* TestClock.adjust(1_000)
          const retry = yield* driver.advance
          expect(retry.nextDelayMs).toBe(Math.min(1_000, scenario.closeMs - 2_000))
          expect(reads).toBe(previousReads + 1)
          expect(cyclePasses).toBe(1)
          // A new driver cannot inherit the previous driver's exit continuation hint.
          const restarted = yield* makeDriver
          expect((yield* restarted.advance).nextDelayMs).toBe(30_000)
          if ('preserveOnUnrelatedError' in scenario) {
            errorKind = BrokerReadErrorKind.Authentication
            errorMarked = false
            yield* TestClock.adjust(1_000)
            expect((yield* driver.advance).nextDelayMs).toBe(30_000)
            errorKind = BrokerReadErrorKind.Timeout
            errorMarked = true
            yield* TestClock.adjust(30_000)
            const previousReads = reads
            // Unrelated error while remaining > 0 must NOT wipe postExitCloseAt; fast missing-cut retry resumes.
            expect((yield* driver.advance).nextDelayMs).toBe(1_000)
            expect(reads).toBe(previousReads + 1)
            expect(cyclePasses).toBe(1)
            return
          }
          if (scenario.closeMs < 30_000) {
            yield* TestClock.adjust(1_000)
            expect((yield* driver.advance).nextDelayMs).toBe(30_000)
            expect(cyclePasses).toBe(1)
            return
          }
          unavailable = false
          yield* TestClock.adjust(1_000)
          yield* driver.advance
          expect(cyclePasses).toBe(2)
          // Successful reconciliation clears the hint; later absence is not a post-exit retry.
          unavailable = true
          yield* TestClock.adjust(30_000)
          expect((yield* driver.advance).nextDelayMs).toBe(30_000)
        }
      }).pipe(
        Effect.provideService(BrokerRead, {
          ...services.brokerRead,
          account: Effect.suspend(() => {
            reads += 1
            return unavailable
              ? Effect.fail(
                  new BrokerReadError({
                    operation: 'preflight',
                    kind: errorKind,
                    retryable: true,
                    message: 'synthetic missing cut',
                    ...(errorMarked ? { observationFailure: 'NO_ADMISSIBLE_CUT' as const } : {}),
                  }),
                )
              : services.brokerRead.account
          }),
        }),
        Effect.provideService(CycleStore, cycleStore),
        withExecutionStores(services.executionStore),
        withFixtureIntentStore(),
        withFixtureMutationStore(),
        Effect.provideService(WriterFence, services.writerFence),
        Effect.provideService(CandidateObservationStore, { record: forbidden, latestJevWindowEnd: forbidden }),
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )
  } finally {
    pass.mockRestore()
  }
})

test.each([
  { kind: BrokerReadErrorKind.Timeout, marked: true, retryable: true, refreshesEarly: true },
  { kind: BrokerReadErrorKind.ObservationPending, marked: false, retryable: true, refreshesEarly: true },
  { kind: BrokerReadErrorKind.Timeout, marked: false, retryable: true, refreshesEarly: false },
  { kind: BrokerReadErrorKind.RateLimited, marked: true, retryable: true, refreshesEarly: false },
  { kind: BrokerReadErrorKind.Timeout, marked: true, retryable: false, refreshesEarly: false },
])('an admitted event revalidates only transient local broker absence: $kind/$marked/$retryable', async (scenario) => {
  const fixture = await executionLifecycleFixture()
  const services = makeExactReconciliationServices(Authority.Execution)
  const forbidden = () => Effect.die(new Error('unreconciled broker evidence cannot acquire, bind or mutate'))
  let published = false
  let reads = 0
  let cyclePasses = 0
  const pass = spyOn(executionCycleModule, 'runRecoveryFirstCyclePass').mockImplementation(() =>
    Effect.sync(() => {
      cyclePasses += 1
      return {
        outcome: 'RECOVERED' as const,
        action: 'WAITING' as const,
        waitReason: 'JEV_POSITION_HELD' as const,
        observedAt: evaluatedAt,
        cycle,
      }
    }),
  )
  const cycleStore: CycleStoreShape = cycleStoreFixture({
    readOldestUnfinished: () => Effect.succeed(Option.none()),
  })
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(evaluatedAt))
        const driver = yield* fixtureRecoveryDriver(fixture, forbidden)
        const initial = yield* Effect.exit(driver.advance)
        if (!scenario.retryable) {
          expect(Exit.isFailure(initial)).toBe(true)
          expect(reads).toBe(1)
          expect(cyclePasses).toBe(0)
          return
        }
        if (Exit.isFailure(initial)) return yield* Effect.failCause(initial.cause)
        const unavailable = initial.value
        expect(unavailable.observation).toMatchObject(
          scenario.kind === BrokerReadErrorKind.ObservationPending
            ? { result: 'SUCCESS', waitReason: 'BROKER_OBSERVATION_PENDING' }
            : { result: 'FAILURE', operation: 'reconcile' },
        )
        expect(reads).toBe(1)
        expect(cyclePasses).toBe(0)
        const retryDelayMs = scenario.kind === BrokerReadErrorKind.ObservationPending ? 1_000 : 30_000
        expect(unavailable.nextDelayMs).toBe(retryDelayMs)
        expect(unavailable.nextWakeAt).toBe(utcInstantFromEpochMillis(Date.parse(evaluatedAt) + retryDelayMs))

        // The publication precedes even the shorter pending-cut deadline; admission still revalidates evidence.
        published = true
        yield* TestClock.adjust(500)
        const freshWake = yield* driver.advance
        expect(reads).toBe(scenario.refreshesEarly ? 2 : 1)
        expect(cyclePasses).toBe(scenario.refreshesEarly ? 1 : 0)
        if (scenario.refreshesEarly) {
          expect(freshWake.observation).toMatchObject({ result: 'SUCCESS', outcome: 'RECOVERED' })
        } else {
          expect(freshWake.observation).toMatchObject({ result: 'FAILURE', operation: 'reconcile' })
          yield* TestClock.adjust(29_500)
          const due = yield* driver.advance
          expect(due.observation).toMatchObject({ result: 'SUCCESS', outcome: 'RECOVERED' })
          expect(reads).toBe(2)
          expect(cyclePasses).toBe(1)
        }
      }).pipe(
        Effect.provideService(BrokerRead, {
          ...services.brokerRead,
          account: Effect.suspend(() => {
            reads += 1
            return published
              ? services.brokerRead.account
              : Effect.fail(
                  new BrokerReadError({
                    operation: 'preflight',
                    kind: scenario.kind,
                    retryable: scenario.retryable,
                    message: 'synthetic broker preflight failure',
                    ...(scenario.marked ? { observationFailure: 'NO_ADMISSIBLE_CUT' as const } : {}),
                  }),
                )
          }),
        }),
        Effect.provideService(CycleStore, cycleStore),
        withExecutionStores(services.executionStore),
        withFixtureIntentStore(),
        withFixtureMutationStore(),
        Effect.provideService(WriterFence, services.writerFence),
        Effect.provideService(CandidateObservationStore, { record: forbidden, latestJevWindowEnd: forbidden }),
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )
  } finally {
    pass.mockRestore()
  }
})

test.each(['preflight', 'build-decision'] as const)(
  'a busy preparation lease during %s gates market wakes and schedules a fresh read in one second',
  async (phase) => {
    const fixture = await executionLifecycleFixture()
    const services = makeExactReconciliationServices(Authority.Execution)
    const contention = new ExecutionStoreError({
      operation: 'reconciliation',
      failure: 'query',
      message: 'reconciliation store operation failed',
      cause: new ReconciliationStoreError({
        operation: 'reconcile',
        failure: 'preparation-contention',
        message: 'preparation lease is held',
        cause: new WriterFenceError({ operation: 'transaction', failure: 'busy', message: 'writer lease held' }),
      }),
    })
    let held = true
    let reconciliationAttempts = 0
    let decisionAttempts = 0
    const executionStore = {
      ...services.executionStore,
      reconcile: (id, snapshot) =>
        Effect.gen(function* () {
          reconciliationAttempts += 1
          if (held && (phase === 'preflight' || decisionAttempts > 0)) return yield* contention
          return yield* services.executionStore.reconcile(id, snapshot)
        }),
    } satisfies ExecutionStores
    const store = cycleStoreFixture({ readOldestUnfinished: () => Effect.succeed(Option.some(cycle)) })
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(evaluatedAt))
        const driver = yield* fixtureRecoveryDriver(fixture, (_cycle, reconcile, readForPricing) =>
          Effect.gen(function* () {
            decisionAttempts += 1
            const read =
              phase === 'build-decision' && readForPricing !== undefined
                ? readForPricing(fixture.policy.maxBrokerStateAgeMs).pipe(Effect.asVoid)
                : reconcile.pipe(Effect.asVoid)
            yield* read.pipe(
              Effect.mapError((cause) =>
                decisionBuildError(
                  retryableOperationalError({
                    component: 'database',
                    operation: 'reconciliation',
                    message: 'same-pass reconciliation store operation failed',
                    cause,
                  }),
                ),
              ),
            )
            return yield* new CycleDecisionBuildError({ failure: 'not-ready', message: 'entry evidence pending' })
          }),
        )
        const first = yield* driver.advance
        expect(first.observation).toMatchObject({ result: 'FAILURE', failure: 'database' })
        const deadline = utcInstantFromEpochMillis(Date.parse(evaluatedAt) + 1_000)
        expect(first.nextWakeAt).toBe(deadline)
        expect(
          Result.getOrThrow(
            executionControllerSuccessorSchedule(
              {},
              {
                completedAt: first.observation.observedAt,
                observation: first.observation,
                outcome: { _tag: ExecutionControllerOutcome.Blocked, nextWakeAt: deadline },
              },
            ),
          ),
        ).toEqual({ nextDueAt: deadline, marketEligibleAt: deadline })
        expect(reconciliationAttempts).toBe(phase === 'preflight' ? 1 : 2)
        expect(decisionAttempts).toBe(phase === 'preflight' ? 0 : 1)
        yield* TestClock.adjust(500)
        const stillHeld = yield* driver.advance
        expect(stillHeld.observation).toMatchObject({ result: 'FAILURE', failure: 'database' })
        expect(stillHeld.nextWakeAt).toBe(utcInstantFromEpochMillis(Date.parse(evaluatedAt) + 1_500))
        expect(reconciliationAttempts).toBe(phase === 'preflight' ? 2 : 3)
        expect(decisionAttempts).toBe(phase === 'preflight' ? 0 : 2)
        held = false
        yield* TestClock.adjust(1_000)
        const afterWake = yield* driver.advance
        expect(afterWake.observation).toMatchObject({ result: 'SUCCESS', recoveryAction: 'WAITING' })
        expect(reconciliationAttempts).toBe(phase === 'preflight' ? 3 : 4)
        expect(decisionAttempts).toBe(phase === 'preflight' ? 1 : 3)
      }).pipe(
        Effect.provideService(BrokerRead, services.brokerRead),
        Effect.provideService(CycleStore, store),
        withExecutionStores(executionStore),
        withFixtureIntentStore(noProtection),
        withFixtureMutationStore(),
        Effect.provideService(WriterFence, services.writerFence),
        withEmptyCandidateObservations,
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )
  },
)

test('a pending broker cut waits without cycle or order I/O and rechecks expiry on the next pass', async () => {
  const fixture = await executionLifecycleFixture()
  const services = makeExactReconciliationServices(Authority.Execution)
  const passes: AutonomousCyclePassObservation[] = []
  let reads = 0
  let kind = BrokerReadErrorKind.ObservationPending
  const forbidden = () => Effect.die(new Error('an unavailable observation cannot acquire, bind or mutate'))
  const cycleStore: CycleStoreShape = cycleStoreFixture({
    readOldestUnfinished: () => Effect.succeed(Option.none()),
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(evaluatedAt))
      const driver = yield* fixtureRecoveryDriver(fixture, forbidden, {
        startup: {
          cycleBindingId: cycle.identity.qualificationRunId,
          recordPass: (pass) =>
            Effect.sync(() => {
              passes.push(pass)
            }),
        },
      })
      const first = yield* driver.advance
      expect(first.observation).toMatchObject({
        result: 'SUCCESS',
        outcome: 'WAITING',
        waitReason: 'BROKER_OBSERVATION_PENDING',
      })
      expect('result' in first).toBe(false)
      expect(first.nextDelayMs).toBe(1_000)
      expect(first.nextWakeAt).toBe(utcInstantFromEpochMillis(Date.parse(evaluatedAt) + 1_000))
      // This retains the pending cut's one-shot continuation without authorizing unreconciled cycle work.
      yield* TestClock.adjust(first.nextDelayMs ?? driver.nextDelayMs)
      const second = yield* driver.advance
      expect(reads).toBe(2)
      expect(second.nextDelayMs).toBe(1_000)
      expect(second.nextWakeAt).toBe(utcInstantFromEpochMillis(Date.parse(evaluatedAt) + 2_000))
      kind = BrokerReadErrorKind.Timeout
      const expired = yield* driver.advance
      expect(expired.observation).toMatchObject({ result: 'FAILURE', operation: 'reconcile' })
      expect(expired.nextDelayMs).toBe(30_000)
      expect(expired.nextWakeAt).toBe(utcInstantFromEpochMillis(Date.parse(evaluatedAt) + 31_000))
      expect(reads).toBe(3)
      kind = BrokerReadErrorKind.RateLimited
      yield* TestClock.adjust(30_000)
      const rateLimited = yield* driver.advance
      expect(rateLimited.observation).toMatchObject({ result: 'FAILURE', operation: 'reconcile' })
      expect(rateLimited.nextDelayMs).toBe(30_000)
      expect(rateLimited.nextWakeAt).toBe(utcInstantFromEpochMillis(Date.parse(evaluatedAt) + 61_000))
      expect(passes).toEqual([first.observation, second.observation, expired.observation, rateLimited.observation])
    }).pipe(
      Effect.provideService(BrokerRead, {
        ...services.brokerRead,
        account: Effect.suspend(() => {
          reads += 1
          return Effect.fail(
            new BrokerReadError({ operation: 'preflight', kind, retryable: true, message: `cache read ${kind}` }),
          )
        }),
      }),
      Effect.provideService(CycleStore, cycleStore),
      withExecutionStores(services.executionStore),
      withFixtureIntentStore(noProtection),
      withFixtureMutationStore(),
      Effect.provideService(WriterFence, services.writerFence),
      Effect.provideService(CandidateObservationStore, { record: forbidden, latestJevWindowEnd: forbidden }),
      provideJevTestServices,
      Effect.provide(TestClock.layer()),
    ),
  )
})

test.each([
  [false, DecisionReadinessReason.SnapshotCoverage, undefined, undefined],
  [true, DecisionReadinessReason.SnapshotCoverage, undefined, undefined],
  [false, DecisionReadinessReason.InferenceUnavailable, undefined, undefined],
  [false, DecisionReadinessReason.SignalWindowObserved, 7_000, 7_000],
  [false, DecisionReadinessReason.LookbackWarmup, 7_000, 7_000],
  [false, DecisionReadinessReason.SignalWindowObserved, -1_000, undefined],
] as const)(
  'reuses preflight and retains waiting evidence for bound=%s reason=%s boundary=%s delay=%s',
  async (bound, reason, boundaryDelayMs, expectedNextDelayMs) => {
    const fixture = await executionLifecycleFixture()
    const services = makeExactReconciliationServices(Authority.Execution)
    let reconciliationWrites = 0
    const executionStore = {
      ...services.executionStore,
      reconcile: (accountId, snapshot) =>
        Effect.sync(() => {
          reconciliationWrites += 1
        }).pipe(Effect.andThen(services.executionStore.reconcile(accountId, snapshot))),
    } satisfies ReconciliationStoreShape
    const forbidden = () => Effect.die(new Error('waiting entry must not mutate or bind a cycle'))
    const store: CycleStoreShape = cycleStoreFixture({
      readOldestUnfinished: () => Effect.succeed(Option.some(bound ? fixture.boundCycle : cycle)),
      readDecisionDocument: () => (bound ? Effect.succeed(Option.some(fixture.document)) : forbidden()),
    })
    const readiness = {
      reason,
      message: 'intraday symbol lacks the complete rolling lookback baseline',
      symbol: 'IWM',
      ...(boundaryDelayMs === undefined
        ? {}
        : { availableAt: utcInstantFromEpochMillis(Date.parse(evaluatedAt) + boundaryDelayMs) }),
    }
    const counts = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(evaluatedAt))
        const driver = yield* fixtureRecoveryDriver(fixture, (_subject, reconcile) =>
          reconcile.pipe(
            Effect.mapError(
              (cause) => new CycleDecisionBuildError({ failure: 'operational', message: cause.message, cause }),
            ),
            Effect.andThen(
              Effect.fail(new CycleDecisionBuildError({ failure: 'not-ready', message: readiness.message, readiness })),
            ),
          ),
        )
        const first = yield* driver.advance
        expect(first.observation).toMatchObject({
          result: 'SUCCESS',
          recoveryAction: 'WAITING',
          ...(bound ? { waitReason: 'reconciliation-not-later' } : { readiness }),
        })
        const initialDeadlineDelayMs =
          expectedNextDelayMs ?? (bound ? 30_000 : unusedEntryExpiresAt(cycle) - Date.parse(evaluatedAt))
        expect(first.nextDelayMs).toBe(initialDeadlineDelayMs)
        expect(first.nextWakeAt).toBe(utcInstantFromEpochMillis(Date.parse(evaluatedAt) + initialDeadlineDelayMs))
        const firstCount = reconciliationWrites
        const second = yield* driver.advance
        expect(second.nextDelayMs).toBe(initialDeadlineDelayMs)
        const secondCount = reconciliationWrites
        yield* TestClock.adjust(30_000)
        const elapsed = yield* driver.advance
        expect(elapsed.nextDelayMs).toBe(
          bound ? 30_000 : unusedEntryExpiresAt(cycle) - Date.parse(evaluatedAt) - 30_000,
        )
        return [firstCount, secondCount, reconciliationWrites]
      }).pipe(
        Effect.provideService(BrokerRead, reconciliationProjectionFixture(services.brokerRead)),
        Effect.provideService(CycleStore, store),
        withExecutionStores(executionStore),
        withFixtureIntentStore({
          ...noProtection,
          commit: (intent) =>
            bound
              ? Effect.succeed({
                  record: storedIntent(intent, IntentState.Terminal, evaluatedAt, TerminalOutcome.Filled),
                  deduplicated: true,
                })
              : forbidden(),
          read: (intentId) => {
            if (!bound) return forbidden()
            const intent = fixture.intents.find((item) => item.intentId === intentId)
            return Effect.succeed(
              intent === undefined
                ? Option.none()
                : Option.some(storedIntent(intent, IntentState.Terminal, evaluatedAt, TerminalOutcome.Filled)),
            )
          },
        }),
        withFixtureMutationStore({
          latest: () => (bound ? Effect.as(Effect.void, undefined) : forbidden()),
        }),
        Effect.provideService(WriterFence, services.writerFence),
        withEmptyCandidateObservations,
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(counts).toEqual(bound || reason === DecisionReadinessReason.InferenceUnavailable ? [1, 2, 3] : [1, 1, 2])
  },
)

test('an admitted source wake refreshes a changed broker cut before decision work', async () => {
  const fixture = await executionLifecycleFixture()
  const services = makeExactReconciliationServices(Authority.Execution)
  const readiness = {
    reason: DecisionReadinessReason.SnapshotCoverage,
    message: 'Entry features are incomplete',
  } as const
  const pendingFeeCut = new BrokerReadError({
    operation: 'preflight',
    kind: BrokerReadErrorKind.ObservationPending,
    retryable: true,
    observationFailure: 'CASH_FEES_PENDING',
    message: 'New broker cut contains an unposted fee',
  })
  let current = true
  let brokerReads = 0
  let decisionReads = 0
  const brokerRead = reconciliationProjectionFixture(
    {
      ...services.brokerRead,
      account: Effect.suspend(() => {
        brokerReads += 1
        return current ? services.brokerRead.account : Effect.fail(pendingFeeCut)
      }),
    },
    Effect.sync(() => current),
  )
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(evaluatedAt))
      const driver = yield* fixtureRecoveryDriver(fixture, (_cycle, reconcile) =>
        Effect.gen(function* () {
          yield* reconcile.pipe(
            Effect.mapError(
              (cause) => new CycleDecisionBuildError({ failure: 'database', message: cause.message, cause }),
            ),
          )
          decisionReads += 1
          return yield* new CycleDecisionBuildError({ failure: 'not-ready', message: readiness.message, readiness })
        }),
      )
      expect((yield* driver.advance).observation).toMatchObject({ result: 'SUCCESS', readiness })
      yield* TestClock.adjust(500)
      expect((yield* driver.advance).observation).toMatchObject({ result: 'SUCCESS', readiness })
      expect(brokerReads).toBe(1)
      expect(decisionReads).toBe(2)

      current = false
      yield* TestClock.adjust(500)
      expect((yield* driver.advance).observation).toMatchObject({
        result: 'SUCCESS',
        waitReason: 'BROKER_OBSERVATION_PENDING',
      })
      expect(brokerReads).toBe(2)
      expect(decisionReads).toBe(2)
    }).pipe(
      Effect.provideService(BrokerRead, brokerRead),
      Effect.provideService(
        CycleStore,
        cycleStoreFixture({ readOldestUnfinished: () => Effect.succeed(Option.some(cycle)) }),
      ),
      withExecutionStores(services.executionStore),
      withFixtureIntentStore(noProtection),
      withFixtureMutationStore(),
      Effect.provideService(WriterFence, services.writerFence),
      withEmptyCandidateObservations,
      provideJevTestServices,
      Effect.provide(TestClock.layer()),
    ),
  )
})

test('source-wait reuse check failure retains reconciliation backoff and preflight handling', async () => {
  const fixture = await executionLifecycleFixture()
  const services = makeExactReconciliationServices(Authority.Execution)
  const readiness = {
    reason: DecisionReadinessReason.SnapshotCoverage,
    message: 'Entry features are incomplete',
  } as const
  const checkFailure = new BrokerReadError({
    operation: 'preflight',
    kind: BrokerReadErrorKind.Timeout,
    retryable: true,
    message: 'Broker observation persistence failed',
  })
  const pendingFeeCut = new BrokerReadError({
    operation: 'preflight',
    kind: BrokerReadErrorKind.ObservationPending,
    retryable: true,
    observationFailure: 'CASH_FEES_PENDING',
    message: 'New broker cut contains an unposted fee',
  })
  let checkMode: 'ok' | 'fail' = 'ok'
  let accountMode: 'ok' | 'pending-fee' | 'timeout' = 'ok'
  let brokerReads = 0
  let decisionReads = 0
  const brokerRead = reconciliationProjectionFixture(
    {
      ...services.brokerRead,
      account: Effect.suspend(() => {
        brokerReads += 1
        if (accountMode === 'pending-fee') return Effect.fail(pendingFeeCut)
        if (accountMode === 'timeout') return Effect.sleep(60_000).pipe(Effect.andThen(services.brokerRead.account))
        return services.brokerRead.account
      }),
    },
    Effect.suspend(() => (checkMode === 'fail' ? Effect.fail(checkFailure) : Effect.succeed(true))),
  )
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(evaluatedAt))
      const driver = yield* fixtureRecoveryDriver(fixture, (_cycle, reconcile) =>
        Effect.gen(function* () {
          yield* reconcile.pipe(
            Effect.mapError(
              (cause) => new CycleDecisionBuildError({ failure: 'database', message: cause.message, cause }),
            ),
          )
          decisionReads += 1
          return yield* new CycleDecisionBuildError({ failure: 'not-ready', message: readiness.message, readiness })
        }),
      )
      expect((yield* driver.advance).observation).toMatchObject({ result: 'SUCCESS', readiness })
      expect(brokerReads).toBe(1)
      expect(decisionReads).toBe(1)

      checkMode = 'fail'
      yield* TestClock.adjust(500)
      expect((yield* driver.advance).observation).toMatchObject({ result: 'FAILURE', operation: 'reconcile' })

      // Inside reconciliationIntervalMs, the next wake must stay in preflight backoff instead of falling into
      // buildDecision with preflightOnly cleared (which would misclassify pending fees or restrict authority on timeout).
      accountMode = 'pending-fee'
      yield* TestClock.adjust(500)
      expect((yield* driver.advance).observation).toMatchObject({ result: 'FAILURE', operation: 'reconcile' })
      expect(brokerReads).toBe(1)
      expect(decisionReads).toBe(1)

      // Once backoff expires, reconciliation runs in preflight and classifies CASH_FEES_PENDING cleanly as WAITING.
      yield* TestClock.adjust(30_000)
      const pending = yield* driver.advance
      expect(pending.observation).toMatchObject({ result: 'SUCCESS', waitReason: 'BROKER_OBSERVATION_PENDING' })
      expect(pending.nextDelayMs).toBe(30_000)
      expect(brokerReads).toBe(2)
      expect(decisionReads).toBe(1)

      // A timeout on a subsequent preflight retry after a check failure also stays non-restricting.
      accountMode = 'timeout'
      const timedOut = yield* driver.advance.pipe(Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust(30_001)
      expect((yield* Fiber.join(timedOut)).observation).toMatchObject({ result: 'FAILURE', operation: 'reconcile' })
      expect(brokerReads).toBe(3)
      expect(decisionReads).toBe(1)
    }).pipe(
      Effect.provideService(BrokerRead, brokerRead),
      Effect.provideService(
        CycleStore,
        cycleStoreFixture({ readOldestUnfinished: () => Effect.succeed(Option.some(cycle)) }),
      ),
      withExecutionStores(services.executionStore),
      withFixtureIntentStore(noProtection),
      withFixtureMutationStore(),
      Effect.provideService(WriterFence, services.writerFence),
      withEmptyCandidateObservations,
      provideJevTestServices,
      Effect.provide(TestClock.layer()),
    ),
  )
})

test('source-wait reuse rejects an observation whose freshness expires during cut revalidation', async () => {
  const fixture = await executionLifecycleFixture()
  const services = makeExactReconciliationServices(Authority.Execution)
  const readiness = {
    reason: DecisionReadinessReason.SnapshotCoverage,
    message: 'Entry features are incomplete',
  } as const
  const boundaryAt = utcInstantFromEpochMillis(Date.parse(reconciledAt) + 30_000)
  const refreshed = reconciliationResultAt(boundaryAt)
  let brokerReads = 0
  let revalidationChecks = 0
  const observedReconciledAt: string[] = []
  const brokerRead = reconciliationProjectionFixture(
    {
      ...services.brokerRead,
      account: Effect.suspend(() => {
        brokerReads += 1
        return services.brokerRead.account
      }),
    },
    Effect.sync(() => {
      revalidationChecks += 1
    }).pipe(Effect.andThen(TestClock.adjust(50)), Effect.as(true)),
  )
  const executionStore: ExecutionStores = {
    ...services.executionStore,
    reconcile: (accountId, snapshot) =>
      services.executionStore.reconcile(accountId, snapshot).pipe(
        Effect.map((result) =>
          brokerReads <= 1
            ? result
            : {
                ...result,
                persisted: {
                  ...result.persisted,
                  reconciliation: refreshed.report.reconciliation,
                  metrics: refreshed.report.metrics,
                  accountingHash: refreshed.brokerState.accountingHash,
                  riskContext: refreshed.riskContext,
                },
              },
        ),
      ),
  }
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(evaluatedAt))
      const driver = yield* fixtureRecoveryDriver(fixture, (_cycle, reconcile) =>
        Effect.gen(function* () {
          const facts = yield* reconcile.pipe(
            Effect.mapError(
              (cause) => new CycleDecisionBuildError({ failure: 'database', message: cause.message, cause }),
            ),
          )
          observedReconciledAt.push(facts.report.reconciliation.reconciledAt)
          return yield* new CycleDecisionBuildError({ failure: 'not-ready', message: readiness.message, readiness })
        }),
      )
      expect((yield* driver.advance).observation).toMatchObject({ result: 'SUCCESS', readiness })
      expect(brokerReads).toBe(1)

      // Start 50ms before the 30s freshness boundary from reconciledAt; revalidation runs, crosses the boundary, and
      // must refresh instead of handing an expired reconciliation to decision preparation.
      yield* TestClock.adjust(Date.parse(boundaryAt) - Date.parse(evaluatedAt) - 50)
      expect((yield* driver.advance).observation).toMatchObject({ result: 'SUCCESS', readiness })
      expect(revalidationChecks).toBe(1)
      expect(brokerReads).toBe(2)
      expect(observedReconciledAt).toEqual([reconciledAt, boundaryAt])
    }).pipe(
      Effect.provideService(BrokerRead, brokerRead),
      Effect.provideService(
        CycleStore,
        cycleStoreFixture({ readOldestUnfinished: () => Effect.succeed(Option.some(cycle)) }),
      ),
      withExecutionStores(executionStore),
      withFixtureIntentStore(noProtection),
      withFixtureMutationStore(),
      Effect.provideService(WriterFence, services.writerFence),
      withEmptyCandidateObservations,
      provideJevTestServices,
      Effect.provide(TestClock.layer()),
    ),
  )
})
