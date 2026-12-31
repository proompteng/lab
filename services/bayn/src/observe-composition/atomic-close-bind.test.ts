import { describe, expect, test } from 'bun:test'
import { Cause, Effect, Exit, Option, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { atTestTime } from '../effect-test-support'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import { BrokerRead } from '../broker/alpaca/model'
import { CycleStore, type CycleStoreShape } from '../cycle/store/model'
import {
  ExecutionCycleClosureStoreError,
  makeExecutionCycleClosure,
  type ExecutionCycleClosure,
} from '../db/execution-cycle-closure'
import { IntentState, TerminalOutcome, type Position } from '../execution/contracts'
import { IntentStoreError, type IntentStoreService, type StoredIntent } from '../execution/intents/domain'
import { MutationEventType, type MutationEvent } from '../execution/mutations/model'
import type { ExecutionProgram } from '../execution/runtime-program'
import { WriterFence, type WriterFenceService } from '../execution/writer-fence'
import { utcInstantFromEpochMillis } from '../time'
import {
  cycleStoreFixture,
  intentStoreFixture,
  noProtection,
  withFixtureIntentStore,
  withFixtureMutationStore,
} from '../testing/execution-stores.test-support'
import { executeBoundExecutionCycle } from './execution-cycle/bound-execution'
import {
  accountId,
  calendarRead,
  executionLifecycleFixture,
  heldPosition,
  makeExactReconciliationServices,
  provideDecisionServices,
  reconciliationResultAt,
  sandboxExecutionProgram,
  storedIntent,
  withExecutionStores,
} from './observe-composition-harness.test-support'

const makeTrackingWriterFence = () => {
  let active = false
  let began = 0
  let committed = 0
  let rolledBack = 0
  const events: string[] = []
  const writerFence: WriterFenceService = {
    check: Effect.void,
    transaction: (effect) => {
      if (active) {
        events.push('fence:reenter')
        return effect
      }
      return Effect.gen(function* () {
        active = true
        began += 1
        events.push('fence:begin')
        const exit = yield* Effect.exit(effect)
        active = false
        if (Exit.isSuccess(exit)) {
          committed += 1
          events.push('fence:commit')
          return exit.value
        }
        rolledBack += 1
        events.push('fence:rollback')
        return yield* Effect.failCause(exit.cause)
      })
    },
  }
  return {
    writerFence,
    events,
    counts: () => ({ began, committed, rolledBack }),
  }
}

const seedFilledEntries = (fixture: Awaited<ReturnType<typeof executionLifecycleFixture>>, at: string) => {
  const records = new Map<string, StoredIntent>()
  fixture.intents.forEach((intent, index) => {
    const decision = fixture.document.deltaRisk[index]?.evaluation.decision
    if (decision === undefined) throw new Error('missing entry risk decision')
    records.set(intent.intentId, {
      ...storedIntent(
        { ...intent, riskDecisionId: decision.decisionId },
        IntentState.Terminal,
        at,
        TerminalOutcome.Filled,
      ),
      decision,
    })
  })
  return records
}

describe('atomic close bind and commitClosing coalescing', () => {
  test('coalesces closure bind and commitClosing into a single writer-fence transaction before submit', async () => {
    const fixture = await executionLifecycleFixture()
    const services = makeExactReconciliationServices()
    const at = utcInstantFromEpochMillis(Date.parse(fixture.boundCycle.window.executionCloseAt) - 239_000)
    const position: Position = heldPosition({ symbol: fixture.intent.symbol, observedAt: at })
    const records = seedFilledEntries(fixture, at)
    const tracker = makeTrackingWriterFence()
    let closures: ExecutionCycleClosure | undefined
    let bindCalls = 0
    let commitClosingCalls = 0
    const submitted: string[] = []
    let stagedRecords = new Map(records)

    const program: ExecutionProgram = {
      ...sandboxExecutionProgram(),
      submit: (intentId) =>
        Effect.sync(() => {
          submitted.push(intentId)
          const now = at
          return {
            schemaVersion: 'bayn.paper-mutation-event.v1',
            eventId: 'a'.repeat(64),
            mutationId: 'b'.repeat(64),
            intentId,
            sequence: 1,
            operation: MutationOperation.Submit,
            eventType: MutationEventType.SubmitAccepted,
            requestHash: 'c'.repeat(64),
            consistencyDelayMs: 1_000,
            brokerOrderId: 'close-order-1',
            occurredAt: now,
          } satisfies MutationEvent
        }),
    }
    const store: CycleStoreShape = cycleStoreFixture({
      readOldestUnfinished: () => Effect.succeed(Option.some(fixture.boundCycle)),
    })

    const outcome = await Effect.runPromise(
      atTestTime(Date.parse(at), () =>
        executeBoundExecutionCycle(
          {
            ...fixture.input,
            executionCycleClosureStore: {
              read: () => Effect.succeed(Option.fromUndefinedOr(closures)),
              readLatestReplan: () => Effect.succeed(Option.none()),
              bind: (closure) =>
                tracker.writerFence
                  .transaction(
                    Effect.sync(() => {
                      bindCalls += 1
                      tracker.events.push('store:bind')
                      closures = closure
                      return closure
                    }),
                  )
                  .pipe(
                    Effect.mapError(
                      (cause) =>
                        new ExecutionCycleClosureStoreError({
                          operation: 'bind',
                          failure: 'query',
                          message: 'mock bind fence error',
                          cause,
                        }),
                    ),
                  ),
              bindReplan: () => Effect.die('unexpected bindReplan'),
              containsIntent: () => Effect.succeed(false),
            },
          },
          fixture.preparation,
          fixture.policy,
          fixture.boundCycle,
          fixture.document,
          {
            read: Effect.succeed(reconciliationResultAt(at, 0, 0, [position])),
            refresh: Effect.succeed(reconciliationResultAt(at, 0, 0, [position])),
          },
          { _tag: 'Mutation', executionProgram: program },
        ),
      ).pipe(
        Effect.provideService(CycleStore, store),
        Effect.provideService(BrokerRead, services.brokerRead),
        withFixtureIntentStore({
          ...noProtection,
          commit: () => Effect.die('close path must use commitClosing'),
          commitClosing: (intent, decision) =>
            tracker.writerFence.transaction(
              Effect.sync(() => {
                commitClosingCalls += 1
                tracker.events.push('intent:commitClosing')
                const record: StoredIntent = {
                  intent: {
                    ...intent,
                    riskDecisionId: decision.decisionId,
                    state: IntentState.Approved,
                  },
                  decision,
                  stateVersion: 2,
                  updatedAt: decision.decidedAt,
                }
                stagedRecords.set(intent.intentId, record)
                return { record, deduplicated: false }
              }),
            ),
          read: (id) => Effect.succeed(Option.fromUndefinedOr(stagedRecords.get(id))),
        }),
        withFixtureMutationStore({
          latest: () => Effect.as(Effect.void, undefined),
        }),
        withExecutionStores(services.executionStore),
        Effect.provideService(WriterFence, tracker.writerFence),
        (effect) => provideDecisionServices(effect, calendarRead([])),
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(bindCalls).toBe(1)
    expect(commitClosingCalls).toBe(1)
    expect(tracker.counts()).toEqual({ began: 1, committed: 1, rolledBack: 0 })
    expect(tracker.events).toEqual([
      'fence:begin',
      'fence:reenter',
      'store:bind',
      'fence:reenter',
      'intent:commitClosing',
      'fence:commit',
    ])
    expect(outcome._tag).toBe('PostMutationReconciliation')
    expect(submitted).toHaveLength(1)
    expect(closures?.document.orderedIntentIds).toEqual([submitted[0]!])
    expect(accountId).toBe(fixture.intent.accountId)
  })

  test('rolls back both closure bind and intent commit when commitClosing fails, then succeeds on retry', async () => {
    const fixture = await executionLifecycleFixture()
    const services = makeExactReconciliationServices()
    const at = utcInstantFromEpochMillis(Date.parse(fixture.boundCycle.window.executionCloseAt) - 239_000)
    const position: Position = heldPosition({ symbol: fixture.intent.symbol, observedAt: at })
    const records = seedFilledEntries(fixture, at)
    const tracker = makeTrackingWriterFence()
    let committedClosure: ExecutionCycleClosure | undefined
    let stagedClosure: ExecutionCycleClosure | undefined
    let committedIntents = new Map(records)
    let stagedIntents = new Map(records)
    let failNextCommitClosing = true

    const trackingFence: WriterFenceService = {
      check: Effect.void,
      transaction: (effect) => {
        const isOuter = tracker.events.at(-1) !== 'fence:begin' && !tracker.events.includes('active-outer')
        return tracker.writerFence.transaction(
          Effect.gen(function* () {
            if (isOuter) {
              stagedClosure = committedClosure
              stagedIntents = new Map(committedIntents)
              tracker.events.push('active-outer')
            }
            const exit = yield* Effect.exit(effect)
            if (isOuter) {
              tracker.events.splice(tracker.events.indexOf('active-outer'), 1)
              if (Exit.isSuccess(exit)) {
                committedClosure = stagedClosure
                committedIntents = new Map(stagedIntents)
              } else {
                stagedClosure = committedClosure
                stagedIntents = new Map(committedIntents)
              }
            }
            return yield* exit
          }),
        )
      },
    }

    const runPass = (submitSpy: string[]) =>
      Effect.runPromise(
        atTestTime(Date.parse(at), () =>
          executeBoundExecutionCycle(
            {
              ...fixture.input,
              executionCycleClosureStore: {
                read: () => Effect.succeed(Option.fromUndefinedOr(committedClosure)),
                readLatestReplan: () => Effect.succeed(Option.none()),
                bind: (closure) =>
                  trackingFence
                    .transaction(
                      Effect.sync(() => {
                        stagedClosure = closure
                        return closure
                      }),
                    )
                    .pipe(
                      Effect.mapError(
                        (cause) =>
                          new ExecutionCycleClosureStoreError({
                            operation: 'bind',
                            failure: 'query',
                            message: 'mock bind fence error',
                            cause,
                          }),
                      ),
                    ),
                bindReplan: () => Effect.die('unexpected bindReplan'),
                containsIntent: () => Effect.succeed(false),
              },
            },
            fixture.preparation,
            fixture.policy,
            fixture.boundCycle,
            fixture.document,
            {
              read: Effect.succeed(reconciliationResultAt(at, 0, 0, [position])),
              refresh: Effect.succeed(reconciliationResultAt(at, 0, 0, [position])),
            },
            {
              _tag: 'Mutation',
              executionProgram: {
                ...sandboxExecutionProgram(),
                submit: (intentId) =>
                  Effect.sync(() => {
                    submitSpy.push(intentId)
                    return {
                      schemaVersion: 'bayn.paper-mutation-event.v1',
                      eventId: 'a'.repeat(64),
                      mutationId: 'b'.repeat(64),
                      intentId,
                      sequence: 1,
                      operation: MutationOperation.Submit,
                      eventType: MutationEventType.SubmitAccepted,
                      requestHash: 'c'.repeat(64),
                      consistencyDelayMs: 1_000,
                      brokerOrderId: 'close-order-retry',
                      occurredAt: at,
                    } satisfies MutationEvent
                  }),
              },
            },
          ),
        ).pipe(
          Effect.provideService(
            CycleStore,
            cycleStoreFixture({ readOldestUnfinished: () => Effect.succeed(Option.some(fixture.boundCycle)) }),
          ),
          Effect.provideService(BrokerRead, services.brokerRead),
          withFixtureIntentStore({
            ...noProtection,
            commitClosing: (intent, decision) =>
              trackingFence.transaction(
                Effect.gen(function* () {
                  if (failNextCommitClosing) {
                    failNextCommitClosing = false
                    return yield* new IntentStoreError({
                      operation: 'commit',
                      failure: 'query',
                      message: 'simulated transient commitClosing failure',
                    })
                  }
                  const record: StoredIntent = {
                    intent: { ...intent, riskDecisionId: decision.decisionId, state: IntentState.Approved },
                    decision,
                    stateVersion: 2,
                    updatedAt: decision.decidedAt,
                  }
                  stagedIntents.set(intent.intentId, record)
                  return { record, deduplicated: false }
                }),
              ),
            read: (id) => Effect.succeed(Option.fromUndefinedOr(committedIntents.get(id))),
          }),
          withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
          withExecutionStores(services.executionStore),
          Effect.provideService(WriterFence, trackingFence),
          (effect) => provideDecisionServices(effect, calendarRead([])),
          Effect.provide(TestClock.layer()),
          Effect.exit,
        ),
      )

    const submitted: string[] = []
    const failed = await runPass(submitted)
    expect(Exit.isFailure(failed)).toBe(true)
    if (Exit.isFailure(failed)) {
      expect(Cause.pretty(failed.cause)).toContain('execution close plan durable bind failed')
    }
    expect(committedClosure).toBeUndefined()
    expect(committedIntents.size).toBe(records.size)
    expect(submitted).toEqual([])
    expect(tracker.counts()).toEqual({ began: 1, committed: 0, rolledBack: 1 })

    const retried = await runPass(submitted)
    expect(Exit.isSuccess(retried)).toBe(true)
    expect(committedClosure).toBeDefined()
    expect(submitted).toHaveLength(1)
    expect(tracker.counts()).toEqual({ began: 2, committed: 1, rolledBack: 1 })
  })

  test('does not coalesce commitClosing when mutation evidence already exists for a closing intent', async () => {
    const fixture = await executionLifecycleFixture()
    const services = makeExactReconciliationServices()
    const at = utcInstantFromEpochMillis(Date.parse(fixture.boundCycle.window.executionCloseAt) - 239_000)
    const position: Position = heldPosition({ symbol: fixture.intent.symbol, observedAt: at })
    const records = seedFilledEntries(fixture, at)
    const tracker = makeTrackingWriterFence()
    let bindCalls = 0
    let commitClosingCalls = 0
    const closingIntentStore: IntentStoreService = intentStoreFixture({
      ...noProtection,
      commitClosing: () =>
        Effect.sync(() => {
          commitClosingCalls += 1
          throw new Error('must not coalesce commitClosing when mutation evidence already exists')
        }),
      read: (id) => Effect.succeed(Option.fromUndefinedOr(records.get(id))),
    })

    const outcome = await Effect.runPromise(
      atTestTime(Date.parse(at), () =>
        executeBoundExecutionCycle(
          {
            ...fixture.input,
            executionCycleClosureStore: {
              read: () => Effect.succeed(Option.none()),
              readLatestReplan: () => Effect.succeed(Option.none()),
              bind: (closure) =>
                tracker.writerFence
                  .transaction(
                    Effect.sync(() => {
                      bindCalls += 1
                      return closure
                    }),
                  )
                  .pipe(
                    Effect.mapError(
                      (cause) =>
                        new ExecutionCycleClosureStoreError({
                          operation: 'bind',
                          failure: 'query',
                          message: 'mock bind fence error',
                          cause,
                        }),
                    ),
                  ),
              bindReplan: () => Effect.die('unexpected bindReplan'),
              containsIntent: () => Effect.succeed(false),
            },
          },
          fixture.preparation,
          fixture.policy,
          fixture.boundCycle,
          fixture.document,
          {
            read: Effect.succeed(reconciliationResultAt(at, 0, 0, [position])),
            refresh: Effect.succeed(reconciliationResultAt(at, 0, 0, [position])),
          },
          { _tag: 'CloseOnly', executionProgram: sandboxExecutionProgram() },
        ),
      ).pipe(
        Effect.provideService(
          CycleStore,
          cycleStoreFixture({ readOldestUnfinished: () => Effect.succeed(Option.some(fixture.boundCycle)) }),
        ),
        Effect.provideService(BrokerRead, services.brokerRead),
        withFixtureIntentStore(closingIntentStore),
        withFixtureMutationStore({
          latest: (intentId, operation) =>
            Effect.succeed(
              records.has(intentId) || operation !== MutationOperation.Submit
                ? undefined
                : ({
                    schemaVersion: 'bayn.paper-mutation-event.v1',
                    eventId: 'a'.repeat(64),
                    mutationId: 'b'.repeat(64),
                    intentId,
                    sequence: 1,
                    operation: MutationOperation.Submit,
                    eventType: MutationEventType.SubmitStarted,
                    requestHash: 'c'.repeat(64),
                    consistencyDelayMs: 1_000,
                    occurredAt: at,
                  } satisfies MutationEvent),
            ),
        }),
        withExecutionStores(services.executionStore),
        Effect.provideService(WriterFence, tracker.writerFence),
        (effect) => provideDecisionServices(effect, calendarRead([])),
        Effect.provide(TestClock.layer()),
        Effect.exit,
      ),
    )

    expect(bindCalls).toBe(1)
    expect(commitClosingCalls).toBe(0)
    expect(Exit.isFailure(outcome)).toBe(true)
  })

  test('leaves losing close intents uncommitted when another closure wins the durable bind', async () => {
    const fixture = await executionLifecycleFixture()
    const services = makeExactReconciliationServices()
    const at = utcInstantFromEpochMillis(Date.parse(fixture.boundCycle.window.executionCloseAt) - 239_000)
    const position: Position = heldPosition({ symbol: fixture.intent.symbol, observedAt: at })
    const records = seedFilledEntries(fixture, at)
    const tracker = makeTrackingWriterFence()
    const attemptedClosures: ExecutionCycleClosure[] = []
    let commitClosingCalls = 0
    const closingIntentStore: IntentStoreService = intentStoreFixture({
      ...noProtection,
      commitClosing: (intent, decision) =>
        Effect.sync(() => {
          commitClosingCalls += 1
          const record: StoredIntent = {
            intent: { ...intent, riskDecisionId: decision.decisionId, state: IntentState.Approved },
            decision,
            stateVersion: 2,
            updatedAt: decision.decidedAt,
          }
          return { record, deduplicated: false }
        }),
      read: (id) => Effect.succeed(Option.fromUndefinedOr(records.get(id))),
    })

    const replayClosure = Result.getOrThrow(
      makeExecutionCycleClosure({
        schemaVersion: 'bayn.paper-cycle-closure.v1',
        cycleId: fixture.boundCycle.identity.cycleId,
        entryDecisionHash: fixture.document.contentHash,
        document: fixture.document,
        createdAt: fixture.document.createdAt,
        expiresAt: fixture.document.expiresAt,
      }),
    )

    const outcome = await Effect.runPromise(
      atTestTime(Date.parse(at), () =>
        executeBoundExecutionCycle(
          {
            ...fixture.input,
            executionCycleClosureStore: {
              read: () => Effect.succeed(Option.none()),
              readLatestReplan: () => Effect.succeed(Option.none()),
              bind: (closure) =>
                Effect.sync(() => {
                  attemptedClosures.push(closure)
                  return replayClosure
                }),
              bindReplan: () => Effect.die('unexpected bindReplan'),
              containsIntent: () => Effect.succeed(false),
            },
          },
          fixture.preparation,
          fixture.policy,
          fixture.boundCycle,
          fixture.document,
          {
            read: Effect.succeed(reconciliationResultAt(at, 0, 0, [position])),
            refresh: Effect.succeed(reconciliationResultAt(at, 0, 0, [position])),
          },
          { _tag: 'Mutation', executionProgram: sandboxExecutionProgram() },
        ),
      ).pipe(
        Effect.provideService(
          CycleStore,
          cycleStoreFixture({ readOldestUnfinished: () => Effect.succeed(Option.some(fixture.boundCycle)) }),
        ),
        Effect.provideService(BrokerRead, services.brokerRead),
        withFixtureIntentStore(closingIntentStore),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        withExecutionStores(services.executionStore),
        Effect.provideService(WriterFence, tracker.writerFence),
        (effect) => provideDecisionServices(effect, calendarRead([])),
        Effect.provide(TestClock.layer()),
        Effect.exit,
      ),
    )

    expect(attemptedClosures).toHaveLength(1)
    const attempted = attemptedClosures[0]!
    expect(attempted.cycleId).toBe(replayClosure.cycleId)
    expect(attempted.contentHash).not.toBe(replayClosure.contentHash)
    expect(attempted.document.orderedIntentIds.length).toBeGreaterThan(0)
    expect(attempted.document.orderedIntentIds).not.toEqual(replayClosure.document.orderedIntentIds)
    expect(tracker.counts()).toEqual({ began: 1, committed: 1, rolledBack: 0 })
    expect(commitClosingCalls).toBe(0)
    expect(Exit.isSuccess(outcome)).toBe(true)
    if (Exit.isSuccess(outcome)) {
      expect(outcome.value._tag).not.toBe('PostMutationReconciliation')
    }
  })
})
