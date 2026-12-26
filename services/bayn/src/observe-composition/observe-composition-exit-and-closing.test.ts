import { atTestTime } from '../effect-test-support'
import {
  cycleStoreFixture,
  intentStoreFixture,
  mutationStoreFixture,
  noProtection,
  withFixtureIntentStore,
  withFixtureMutationStore,
} from '../testing/execution-stores.test-support'
import { BrokerMutationError, MutationFailure, MutationOperation } from '../broker/alpaca-mutations/model'
import { advancePositionProtection } from './position-protection-interpreter'
import { IntradayAlphaPhase } from '../strategy/intraday-alpha/constants'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { describe, expect, test } from 'bun:test'
import { Cause, Clock, Deferred, Duration, Effect, Exit, Fiber, Option, Result } from 'effect'
import { TestClock } from 'effect/testing'
import { decodeJevPortfolio, JevPositionStore, JevPurpose } from '../jev/portfolio'
import { JevExitReason, jevMaximumHoldDueAt } from '../jev/exit'
import {
  runRecoveryFirstCyclePass,
  decideExecutionCycleCloseDocument,
  prepareNextMutationIntent,
  ensureExecutionCycleClosure,
} from './execution-cycle'
import { BrokerRead, mutationConsistencyDelayMs } from '../broker/alpaca/model'
import { CycleState, CycleTerminalReason } from '../cycle/model'
import { CycleStore, type CycleStoreShape } from '../cycle/store/model'
import { attachCycleDecisionStoreEvidence } from '../cycle/store/decision-contract'
import { decideCompletion, validateCompletionDocument } from '../cycle/store/decisions'
import { operationalError, retryableOperationalError } from '../errors'
import {
  IntentStore,
  planExecutionIntent,
  type IntentStoreService,
  type StoredIntent,
} from '../execution/intents/domain'
import { MutationEventType, MutationStore, type MutationEvent } from '../execution/mutations/model'
import type { ExecutionProgram } from '../execution/runtime-program'
import { WriterFence, type WriterFenceService } from '../execution/writer-fence'
import { IntradayIngestionDelayDirection, IntradaySnapshotFailure } from '../market-data/intraday/model'
import { makeJevMarketTestSnapshot as makeIntradayMomentumTestSnapshot } from '../testing/jev-market-fixture'
import {
  prepareClosingExecutionCycleDecision,
  makeClosingDecisionPlan,
  runMutationPassWithinTimeout,
} from './decision-builder'
import { executionCycleHasFilledIntent } from './mutation-decisions'
import { makeExecutionCycleClosure } from '../db/execution-cycle-closure'
import {
  Authority,
  IntentState,
  MutationOutcome,
  KillState,
  OrderSide,
  OrderStatus,
  OrderType,
  TerminalOutcome,
  TimeInForce,
  type Order,
  type Position,
} from '../execution/contracts'
import type { ReconciliationPassResult } from '../reconciler'
import { makeExecutionDecisionDocument } from '../shadow-decision-contract'
import { utcInstantFromEpochMillis } from '../time'
import {
  executionDate,
  accountId,
  generationHash,
  evaluatedAt,
  withExecutionStores,
  unusedExecutionStores,
  withEmptyCandidateObservations,
  provideJevTestServices,
  currentIntradayProtocol,
  cycle,
  heldPosition,
  acceptedSubmit,
  calendarRead,
  decisionBrokerRead,
  provideDecisionServices,
  makeExactReconciliationServices,
  sandboxExecutionProgram,
  executionLifecycleFixture,
  reconciliationResultAt,
  storedIntent,
  prepareStoredExecutionStep,
} from './observe-composition-harness.test-support'

describe('OBSERVE runtime composition — exit and closing', () => {
  test('builds a deterministic close and terminalizes an uncommitted close at its submit cutoff', async () => {
    const fixture = await executionLifecycleFixture((policy) => ({
      ...policy,
      maxBrokerStateAgeMs: 3_600_000,
      maxMarketDataAgeMs: 3_600_000,
    }))
    expect(fixture.intent.symbol).toBe('NVDA')
    const observedAt = utcInstantFromEpochMillis(Date.parse(fixture.document.submissionCutoffAt) + 1_000)
    const closeExpiresAt = utcInstantFromEpochMillis(Date.parse(observedAt) + 60_000)
    const position: Position = heldPosition({ symbol: fixture.intent.symbol, observedAt })
    const currentReconciliation = reconciliationResultAt(observedAt, 0, 0, [position])
    const buildClose = (
      entryDocument: typeof fixture.document,
      closeReconciliationResult: ReconciliationPassResult = currentReconciliation,
    ) =>
      Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(observedAt))
          return (yield* prepareClosingExecutionCycleDecision({
            input: fixture.input,
            preparation: fixture.preparation,
            policy: fixture.policy,
            cycle: fixture.boundCycle,
            entryDocument,
            reconcile: Effect.succeed(closeReconciliationResult),
            closeExpiresAt,
          })).document
        }).pipe(
          Effect.provideService(BrokerRead, decisionBrokerRead(calendarRead([]))),
          withExecutionStores(unusedExecutionStores),
          Effect.provideService(WriterFence, {} as WriterFenceService),
          withEmptyCandidateObservations,
          provideJevTestServices,
          Effect.provide(TestClock.layer()),
        ),
      )

    const close = await buildClose(fixture.document)
    const { executionSession: _legacyExecutionSession, ...legacyDocument } = fixture.document
    const legacyFailure = await buildClose(legacyDocument as typeof fixture.document).then(
      () => undefined,
      (cause: unknown) => cause,
    )

    expect(close.executionSession).toEqual(fixture.document.executionSession)
    expect(close.targetPlan.intentTargets).toMatchObject([
      {
        symbol: fixture.intent.symbol,
        side: OrderSide.Sell,
        quantityAtoms: '1000000000',
      },
    ])
    expect(close.targetPlan.intentTargets).toHaveLength(1)
    expect(close.dispatchable).toBe(true)
    expect(close.closeLimitSlippageBps).toBe(fixture.policy.maxAdverseSlippageBps)
    expect(close.entryLimitSlippageBps).toBeUndefined()
    for (const risk of close.deltaRisk) {
      const facts = risk.facts
      if (facts === undefined) throw new Error('close is missing durable risk facts')
      const reference = BigInt(facts.state.referencePriceMicros)
      const limit = BigInt(facts.state.expectedExecutionPriceMicros)
      expect(limit).toBeLessThan(reference)
      expect((reference - limit) * 10_000n).toBeLessThanOrEqual(reference * 10n)
    }
    const { contentHash: _closeHash, ...closeMaterial } = close
    expect(Result.isFailure(makeExecutionDecisionDocument({ ...closeMaterial, closeLimitSlippageBps: 11 }))).toBeTrue()
    expect(Result.isFailure(makeExecutionDecisionDocument({ ...closeMaterial, entryLimitSlippageBps: 10 }))).toBeTrue()
    const { closeLimitSlippageBps: _closeAllowance, ...withoutCloseAllowance } = closeMaterial
    expect(Result.isFailure(makeExecutionDecisionDocument(withoutCloseAllowance))).toBeTrue()
    expect(decideExecutionCycleCloseDocument({ ...close, dispatchable: false })).toEqual({ _tag: 'Block' })
    expect(legacyFailure).toMatchObject({
      _tag: 'CycleRunnerError',
      failure: 'contract',
      message: 'intraday close requires its persisted v3 execution-session binding',
    })

    const committedIntents = new Map<string, StoredIntent>()
    const closeIntentStore: IntentStoreService = intentStoreFixture({
      ...noProtection,
      commit: () => Effect.die(new Error('close admission must use commitClosing')),
      commitClosing: (intent, decision) =>
        Effect.sync(() => {
          const record: StoredIntent = {
            ...storedIntent({ ...intent, riskDecisionId: decision.decisionId }, IntentState.Approved, close.createdAt),
            decision,
          }
          committedIntents.set(intent.intentId, record)
          return { record, deduplicated: false }
        }),
      read: (intentId) => {
        const record = committedIntents.get(intentId)
        return Effect.succeed(record === undefined ? Option.none() : Option.some(record))
      },
    })
    const closeMutationStore = mutationStoreFixture({
      latest: () => Effect.as(Effect.void, undefined),
    })
    const admission = await Effect.runPromise(
      atTestTime(Date.parse(observedAt), () =>
        prepareNextMutationIntent({
          input: {
            ...fixture.input,
            mutationPhase: 'CLOSE',
            executionCycleCloseSubmitCutoffAt: closeExpiresAt,
            executionCycleCloseExpiresAt: closeExpiresAt,
          },
          preparation: fixture.preparation,
          policy: fixture.policy,
          cycle: fixture.boundCycle,
          document: close,
          reconcile: Effect.succeed(currentReconciliation),
        }),
      ).pipe(
        Effect.provideService(BrokerRead, decisionBrokerRead(calendarRead([]))),
        Effect.provideService(IntentStore, closeIntentStore),
        Effect.provideService(MutationStore, closeMutationStore),
        withExecutionStores(unusedExecutionStores),
        Effect.provideService(WriterFence, {} as WriterFenceService),
        withEmptyCandidateObservations,
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(admission).toMatchObject({
      _tag: 'Execute',
      action: 'SUBMIT',
      intentId: close.orderedIntentIds[0],
    })

    const missedCloseSubmitCutoffAt = utcInstantFromEpochMillis(Date.parse(observedAt) + 30_000)
    let missedCloseCommits = 0
    const missedCloseIntentStore: IntentStoreService = intentStoreFixture({
      ...noProtection,
      commit: () => Effect.die(new Error('missed close admission must use commitClosing')),
      commitClosing: () =>
        Effect.sync(() => {
          missedCloseCommits += 1
          throw new Error('missed close cutoff must terminalize before durable intent commit')
        }),
      read: () => Effect.succeed(Option.none()),
    })
    const missedClose = await Effect.runPromise(
      atTestTime(Date.parse(missedCloseSubmitCutoffAt), () =>
        prepareNextMutationIntent({
          input: {
            ...fixture.input,
            mutationPhase: 'CLOSE',
            executionCycleCloseSubmitCutoffAt: missedCloseSubmitCutoffAt,
            executionCycleCloseExpiresAt: closeExpiresAt,
          },
          preparation: fixture.preparation,
          policy: fixture.policy,
          cycle: fixture.boundCycle,
          document: close,
          reconcile: Effect.succeed(currentReconciliation),
          allowSubmit: false,
        }),
      ).pipe(
        Effect.provideService(BrokerRead, decisionBrokerRead(calendarRead([]))),
        Effect.provideService(IntentStore, missedCloseIntentStore),
        Effect.provideService(MutationStore, closeMutationStore),
        withExecutionStores(unusedExecutionStores),
        Effect.provideService(WriterFence, {} as WriterFenceService),
        withEmptyCandidateObservations,
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(missedClose).toEqual({
      _tag: 'Block',
      reason: CycleTerminalReason.MissedSubmission,
      observedAt: missedCloseSubmitCutoffAt,
    })
    expect(missedCloseCommits).toBe(0)
  })

  test('builds an intraday close as a same-session flat execution target', () => {
    const close = Result.getOrThrow(
      makeClosingDecisionPlan(
        {
          strategyName: 'jev',
          executionSessionDate: executionDate,
        },
        ['NVDA', 'AMD', 'NVDA'],
      ),
    )

    expect(close).toEqual({
      schemaVersion: 'bayn.execution-flat-target.v1',
      strategyName: 'jev',
      sessionDate: executionDate,
      targetWeights: { AMD: 0, NVDA: 0 },
      symbols: ['AMD', 'NVDA'],
      reason: 'mandate-close',
    })
  })

  test.each([
    operationalError({
      component: 'market-data',
      operation: 'load',
      message: 'closing quote missing',
      cause: new IntradaySnapshotFailure({ reason: 'not-ready', message: 'closing quote missing' }),
    }),
    operationalError({
      component: 'market-data',
      operation: 'load',
      message: 'closing evidence late',
      cause: new IntradaySnapshotFailure({
        reason: 'freshness',
        message: 'closing evidence late',
        ingestionDelayDirection: IntradayIngestionDelayDirection.AboveMaximum,
      }),
    }),
    retryableOperationalError({ component: 'market-data', operation: 'load', message: 'archive unavailable' }),
  ])('closes reconciled IWM holdings when archive evidence is unavailable: %s', async (archiveFailure) => {
    const fixture = await executionLifecycleFixture()
    const observedAt = utcInstantFromEpochMillis(Date.parse(fixture.boundCycle.window.executionCloseAt) - 239_000)
    const position: Position = heldPosition({
      costBasisMicros: '3400000000',
      symbol: 'IWM',
      quantityAtoms: '34000000000',
      marketValueMicros: '3400000000',
      observedAt,
    })
    const buildClose = (
      reconciliation = reconciliationResultAt(observedAt, 0, 0, [position]),
      failure = archiveFailure,
      at = observedAt,
      replanGenerationHash?: string,
    ) =>
      Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(at))
          return (yield* prepareClosingExecutionCycleDecision({
            input: {
              ...fixture.input,
              intradayMarketData: { ...fixture.input.intradayMarketData, loadSnapshot: () => Effect.fail(failure) },
            },
            preparation: fixture.preparation,
            policy: fixture.policy,
            cycle: fixture.boundCycle,
            entryDocument: fixture.document,
            reconcile: Effect.succeed(reconciliation),
            ...(replanGenerationHash === undefined ? {} : { replanGenerationHash }),
            closeExpiresAt: fixture.boundCycle.window.executionCloseAt,
          })).document
        }).pipe(
          Effect.provideService(BrokerRead, decisionBrokerRead(calendarRead([]))),
          withExecutionStores(unusedExecutionStores),
          Effect.provideService(WriterFence, {} as WriterFenceService),
          withEmptyCandidateObservations,
          provideJevTestServices,
          Effect.provide(TestClock.layer()),
        ),
      )
    const close = await buildClose()
    expect(close.dispatchable).toBeTrue()
    expect(close.closeLimitSlippageBps).toBe(fixture.policy.maxAdverseSlippageBps)
    const { contentHash: _closeHash, ...closeMaterial } = close
    expect(Result.isFailure(makeExecutionDecisionDocument({ ...closeMaterial, closeLimitSlippageBps: 11 }))).toBeTrue()
    expect(close.bindings.executionMarketData).toMatchObject({
      schemaVersion: 'bayn.reconciled-position-liquidation-binding.v1',
      symbols: ['IWM'],
      positions: [{ symbol: 'IWM', quantityAtoms: '34000000000' }],
    })
    expect(close.targetPlan.intentTargets).toMatchObject([
      {
        symbol: 'IWM',
        side: OrderSide.Sell,
        quantityAtoms: '34000000000',
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
      },
    ])
    expect(close.targetPlan.intentTargets).toHaveLength(1)
    expect((await buildClose()).contentHash).toBe(close.contentHash)
    const rejectedClose = await buildClose(reconciliationResultAt(observedAt, 1, 0, [position])).then(
      () => undefined,
      (cause: unknown) => cause,
    )
    expect(rejectedClose).toMatchObject({
      _tag: 'ExecutionCloseAwaitingReconciliation',
      unknownMutationCount: 1,
    })

    const residual = await buildClose(
      reconciliationResultAt(observedAt, 0, 0, [
        { ...position, quantityAtoms: '1000000000', marketValueMicros: '100000000' },
      ]),
      archiveFailure,
      observedAt,
      close.contentHash,
    )
    expect(residual.targetPlan.intentTargets).toMatchObject([
      { symbol: 'IWM', side: OrderSide.Sell, quantityAtoms: '1000000000' },
    ])
    expect(residual.orderedIntentIds).not.toEqual(close.orderedIntentIds)
    const fractional = await buildClose(
      reconciliationResultAt(observedAt, 0, 0, [
        { ...position, quantityAtoms: '500000000', marketValueMicros: '50000000' },
      ]),
      archiveFailure,
      observedAt,
      residual.contentHash,
    )
    expect(fractional.targetPlan.intentTargets).toMatchObject([
      { symbol: 'IWM', side: OrderSide.Sell, quantityAtoms: '500000000' },
    ])

    for (const reason of ['identity', 'ordering', 'hash', 'lineage', 'rows', 'coverage'] as const) {
      const invalid = operationalError({
        component: 'market-data',
        operation: 'load',
        message: 'invalid archive evidence',
        cause: new IntradaySnapshotFailure({ reason, message: 'invalid archive evidence' }),
      })
      const failure = await buildClose(undefined, invalid).then(
        () => undefined,
        (cause: unknown) => cause,
      )
      expect(failure).toMatchObject({ _tag: 'CycleRunnerError' })
    }
    const beforeClose = await buildClose(undefined, archiveFailure, fixture.document.createdAt).then(
      () => undefined,
      (cause: unknown) => cause,
    )
    expect(beforeClose).toMatchObject({
      _tag: 'ExecutionCloseAwaitingMarketData',
    })
    const afterClose = await buildClose(undefined, archiveFailure, fixture.boundCycle.window.executionCloseAt).then(
      () => undefined,
      (cause: unknown) => cause,
    )
    expect(afterClose).toMatchObject({ _tag: 'ExecutionCloseAwaitingMarketData' })
  })

  test.each([
    ['initial', 1_000, 17_500],
    ['residual', 1_000, 17_500],
    ['initial', 8_000, 18_001],
    ['residual', 8_000, 18_001],
    ['initial', 11_000, 24_001],
    ['residual', 11_000, 24_001],
  ] as const)(
    'cancels a stuck close archive read during %s closure with %i ms reconciliation within the pass budget',
    async (phase, reconciliationMs, expectedCloseMs) => {
      const fixture = await executionLifecycleFixture()
      const startedAt = Date.parse(fixture.boundCycle.window.executionCloseAt) - 239_000
      let reads = 0
      let reconciliations = 0
      let finalized = 0
      let committedIntents = 0
      const committedRecords = new Map<string, StoredIntent>()
      const terminalIntentIds = new Set(fixture.document.orderedIntentIds)
      const close = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(startedAt)
          const reading = yield* Deferred.make<void>()
          const reconciliationAt = (observedAt: string) =>
            reconciliationResultAt(observedAt, 0, 0, [heldPosition({ symbol: 'IWM', observedAt })])
          const reconcile = Effect.gen(function* () {
            yield* Effect.sleep(Duration.millis(reconciliationMs))
            reconciliations += 1
            const observedAt = utcInstantFromEpochMillis(yield* Clock.currentTimeMillis)
            return reconciliationAt(observedAt)
          })
          const previousDocument =
            phase === 'initial'
              ? undefined
              : (yield* prepareClosingExecutionCycleDecision({
                  input: fixture.input,
                  preparation: fixture.preparation,
                  policy: fixture.policy,
                  cycle: fixture.boundCycle,
                  entryDocument: fixture.document,
                  closeExpiresAt: fixture.boundCycle.window.executionCloseAt,
                  reconcile: Effect.succeed(reconciliationAt(utcInstantFromEpochMillis(startedAt))),
                })).document
          for (const id of previousDocument?.orderedIntentIds ?? []) terminalIntentIds.add(id)
          const previousClosure =
            previousDocument === undefined
              ? undefined
              : Result.getOrThrow(
                  makeExecutionCycleClosure({
                    schemaVersion: 'bayn.paper-cycle-closure.v1',
                    cycleId: fixture.boundCycle.identity.cycleId,
                    entryDecisionHash: fixture.document.contentHash,
                    document: previousDocument,
                    createdAt: previousDocument.createdAt,
                    expiresAt: previousDocument.expiresAt,
                  }),
                )
          const closing = yield* Effect.gen(function* () {
            yield* Effect.sleep(Duration.seconds(2))
            const result = yield* ensureExecutionCycleClosure({
              input: {
                ...fixture.input,
                executionCycleClosureStore: {
                  read: () => Effect.succeed(Option.fromUndefinedOr(previousClosure)),
                  readLatestReplan: () => Effect.succeed(Option.none()),
                  bind: (closure) => Effect.succeed(closure),
                  bindReplan: (closure) => Effect.succeed(closure),
                  containsIntent: () => Effect.succeed(false),
                },
                intradayMarketData: {
                  ...fixture.input.intradayMarketData,
                  loadSnapshot: () =>
                    Effect.gen(function* () {
                      reads += 1
                      yield* Deferred.succeed(reading, undefined)
                      return yield* Effect.never
                    }).pipe(
                      Effect.ensuring(
                        Effect.sync(() => {
                          finalized += 1
                        }),
                      ),
                    ),
                },
              },
              preparation: fixture.preparation,
              policy: fixture.policy,
              cycle: fixture.boundCycle,
              entryDocument: fixture.document,
              closeWindow: {
                startAt: utcInstantFromEpochMillis(startedAt),
                submitCutoffAt: fixture.boundCycle.window.executionCloseAt,
                expiresAt: fixture.boundCycle.window.executionCloseAt,
              },
              reconcile,
              refreshReconciliation: reconcile,
              existing: previousClosure,
            })
            if (result._tag !== 'Close') throw new Error('expected a created close')
            const admission = yield* prepareNextMutationIntent({
              input: {
                ...fixture.input,
                mutationPhase: 'CLOSE',
                executionCycleCloseSubmitCutoffAt: fixture.boundCycle.window.executionCloseAt,
                executionCycleCloseExpiresAt: fixture.boundCycle.window.executionCloseAt,
              },
              preparation: fixture.preparation,
              policy: fixture.policy,
              cycle: fixture.boundCycle,
              document: result.document,
              reconcile: result.reconciliation === undefined ? reconcile : Effect.succeed(result.reconciliation),
            })
            if (admission._tag !== 'Execute') throw new Error('expected the closing intent to be admitted')
            return result.document
          }).pipe((operation) => runMutationPassWithinTimeout(operation, 30_000), Effect.forkChild)
          yield* TestClock.adjust(Duration.seconds(20))
          yield* Deferred.await(reading)
          yield* TestClock.adjust(Duration.seconds(24))
          return yield* Fiber.join(closing)
        }).pipe(
          Effect.provideService(BrokerRead, decisionBrokerRead(calendarRead([]))),
          withFixtureIntentStore({
            ...noProtection,
            read: (intentId) =>
              Effect.succeed(
                terminalIntentIds.has(intentId)
                  ? Option.some(
                      storedIntent(
                        { ...fixture.intent, intentId },
                        IntentState.Terminal,
                        utcInstantFromEpochMillis(startedAt),
                      ),
                    )
                  : Option.fromUndefinedOr(committedRecords.get(intentId)),
              ),
            commit: () => Effect.die('close admission must use commitClosing'),
            commitClosing: (intent) =>
              Effect.gen(function* () {
                committedIntents += 1
                const observedAt = utcInstantFromEpochMillis(yield* Clock.currentTimeMillis)
                const record = storedIntent(intent, IntentState.Planned, observedAt)
                committedRecords.set(intent.intentId, record)
                return { record, deduplicated: false }
              }),
          }),
          withFixtureMutationStore({
            latest: () => Effect.as(Effect.void, undefined),
          }),
          withExecutionStores(unusedExecutionStores),
          Effect.provideService(WriterFence, {} as WriterFenceService),
          withEmptyCandidateObservations,
          provideJevTestServices,
          Effect.provide(TestClock.layer()),
        ),
      )
      expect(reads).toBe(1)
      expect(finalized).toBe(1)
      expect(reconciliations).toBe(2)
      expect(committedIntents).toBe(1)
      expect(close.createdAt).toBe(utcInstantFromEpochMillis(startedAt + expectedCloseMs))
      expect(close.dispatchable).toBeTrue()
      expect(close.bindings.executionMarketData).toMatchObject({
        schemaVersion: 'bayn.reconciled-position-liquidation-binding.v1',
        positionsObservedAt: close.createdAt,
      })
    },
  )

  test('keeps a rejected execution close intent recoverable while reconciliation still shows an open position', async () => {
    const fixture = await executionLifecycleFixture()
    const observedAt = utcInstantFromEpochMillis(Date.parse(fixture.document.createdAt) + 1_000)
    const closeExpiresAt = utcInstantFromEpochMillis(Date.parse(observedAt) + 60_000)
    const rejected: MutationEvent = {
      schemaVersion: 'bayn.paper-mutation-event.v1',
      eventId: '5'.repeat(64),
      mutationId: '6'.repeat(64),
      intentId: fixture.intent.intentId,
      sequence: 2,
      operation: MutationOperation.Submit,
      eventType: MutationEventType.SubmitRejected,
      requestHash: '7'.repeat(64),
      consistencyDelayMs: 1_000,
      requestId: 'paper-close-rejected-request',
      responseStatus: 422,
      responseContentHash: '8'.repeat(64),
      occurredAt: observedAt,
    }
    const restrictions: string[] = []
    const step = await prepareStoredExecutionStep(
      fixture,
      storedIntent(fixture.intent, IntentState.Terminal, observedAt, TerminalOutcome.Rejected),
      rejected,
      observedAt,
      {
        onRestriction: (reason) => restrictions.push(reason),
        input: {
          ...fixture.input,
          mutationPhase: 'CLOSE',
          executionCycleCloseSubmitCutoffAt: closeExpiresAt,
          executionCycleCloseExpiresAt: closeExpiresAt,
        },
        document: { ...fixture.document, submissionCutoffAt: closeExpiresAt, expiresAt: closeExpiresAt },
        reconciledPositions: [heldPosition({ symbol: fixture.intent.symbol, observedAt })],
      },
    )

    expect(step).toEqual({ _tag: 'Wait', observedAt, waitReason: 'intent-unsuccessful' })
    expect(restrictions).toHaveLength(1)
  })

  test('continues to a later close intent while capping fresh submission before close expiry', async () => {
    const fixture = await executionLifecycleFixture((policy) => ({
      ...policy,
      maxBrokerStateAgeMs: 3_600_000,
      maxMarketDataAgeMs: 3_600_000,
    }))
    const observedAt = utcInstantFromEpochMillis(Date.parse(fixture.document.submissionCutoffAt) + 1_000)
    const closeSubmitCutoffAt = utcInstantFromEpochMillis(Date.parse(observedAt) + 30_000)
    const closeExpiresAt = utcInstantFromEpochMillis(Date.parse(observedAt) + 60_000)
    const positions = ['AMD', fixture.intent.symbol].map((symbol) => heldPosition({ symbol, observedAt }))
    const currentReconciliation = reconciliationResultAt(observedAt, 0, 0, positions)
    const close = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(observedAt))
        return (yield* prepareClosingExecutionCycleDecision({
          input: fixture.input,
          preparation: fixture.preparation,
          policy: fixture.policy,
          cycle: fixture.boundCycle,
          entryDocument: fixture.document,
          reconcile: Effect.succeed(currentReconciliation),
          closeExpiresAt,
        })).document
      }).pipe(
        Effect.provideService(BrokerRead, decisionBrokerRead(calendarRead([]))),
        withExecutionStores(unusedExecutionStores),
        Effect.provideService(WriterFence, {} as WriterFenceService),
        withEmptyCandidateObservations,
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )
    const closeIntents = await Promise.all(
      close.targetPlan.intentTargets.map(async (target, index) => {
        const risk = close.deltaRisk[index]
        if (risk === undefined) throw new Error('PAPER close fixture risk binding is missing')
        return Effect.runPromise(
          planExecutionIntent(
            {
              schemaVersion: 'bayn.intent-plan.v3',
              ...target,
              notionalLimitMicros: risk.notionalLimitMicros,
              limitPriceMicros: risk.limitPriceMicros,
              ...(risk.protection === undefined ? {} : { protection: risk.protection }),
              createdAt: close.createdAt,
            },
            {
              authority: {
                schemaVersion: 'bayn.paper-authority.v1',
                generationHash,
                maximum: Authority.Execution,
                effective: Authority.Execution,
                kill: KillState.Clear,
                version: 1,
                updatedAt: close.createdAt,
              },
            },
          ),
        )
      }),
    )
    const firstIntent = closeIntents[0]
    const secondIntent = closeIntents[1]
    if (firstIntent === undefined || secondIntent === undefined) {
      return expect.unreachable('multi-symbol close fixture requires two intents')
    }
    expect(close.orderedIntentIds).toHaveLength(2)

    const rejected: MutationEvent = {
      schemaVersion: 'bayn.paper-mutation-event.v1',
      eventId: '9'.repeat(64),
      mutationId: 'a'.repeat(64),
      intentId: firstIntent.intentId,
      sequence: 2,
      operation: MutationOperation.Submit,
      eventType: MutationEventType.SubmitRejected,
      requestHash: 'b'.repeat(64),
      consistencyDelayMs: 1_000,
      requestId: 'multi-symbol-close-rejected-request',
      responseStatus: 422,
      responseContentHash: 'c'.repeat(64),
      occurredAt: observedAt,
    }
    const records = new Map<string, StoredIntent>([
      [firstIntent.intentId, storedIntent(firstIntent, IntentState.Terminal, observedAt, TerminalOutcome.Rejected)],
      [
        secondIntent.intentId,
        {
          ...storedIntent(
            { ...secondIntent, riskDecisionId: close.deltaRisk[1]?.evaluation.decision.decisionId },
            IntentState.Approved,
            close.createdAt,
          ),
          decision: close.deltaRisk[1]?.evaluation.decision,
        },
      ],
    ])
    const latestSubmits = new Map<string, MutationEvent | undefined>([
      [firstIntent.intentId, rejected],
      [secondIntent.intentId, undefined],
    ])
    const restrictions: string[] = []
    const step = await prepareStoredExecutionStep(
      fixture,
      records.get(firstIntent.intentId) as StoredIntent,
      rejected,
      observedAt,
      {
        onRestriction: (reason) => restrictions.push(reason),
        input: {
          ...fixture.input,
          mutationPhase: 'CLOSE',
          executionCycleCloseSubmitCutoffAt: closeSubmitCutoffAt,
          executionCycleCloseExpiresAt: closeExpiresAt,
        },
        records,
        latestSubmits,
        document: close,
        reconciledPositions: positions,
      },
    )

    expect(step).toMatchObject({
      _tag: 'Execute',
      action: 'SUBMIT',
      intentId: secondIntent.intentId,
      observedAt,
      submitExpiresAt: closeSubmitCutoffAt,
    })
    expect(restrictions).toHaveLength(1)
  })

  test.each([Authority.Execution, Authority.Observe])(
    'blocks a rejected Jev entry under %s authority',
    async (effectiveAuthority) => {
      const fixture = await executionLifecycleFixture()
      const observedAt = utcInstantFromEpochMillis(Date.parse(fixture.document.createdAt) + 1000)
      const record = storedIntent(fixture.intent, IntentState.Terminal, observedAt, TerminalOutcome.Rejected)
      const restrictions: string[] = []
      const step = await prepareStoredExecutionStep(fixture, record, undefined, observedAt, {
        onRestriction: (reason) => restrictions.push(reason),
        effectiveAuthority,
      })
      expect(step).toEqual({ _tag: 'Block', reason: CycleTerminalReason.Risk, observedAt })
      expect(restrictions).toHaveLength(1)
    },
  )

  test('retains a canceled partial-fill PAPER entry during a calendar outage without restricting authority', async () => {
    const fixture = await executionLifecycleFixture()
    const observedAt = utcInstantFromEpochMillis(Date.parse(fixture.document.createdAt) + 1_000)
    const record = storedIntent(fixture.intent, IntentState.Terminal, observedAt, TerminalOutcome.Canceled)
    const accepted: MutationEvent = {
      schemaVersion: 'bayn.paper-mutation-event.v1',
      eventId: '5'.repeat(64),
      mutationId: '6'.repeat(64),
      intentId: fixture.intent.intentId,
      sequence: 2,
      operation: MutationOperation.Submit,
      eventType: MutationEventType.SubmitAccepted,
      requestHash: '7'.repeat(64),
      consistencyDelayMs: 1_000,
      brokerOrderId: 'single-partial-canceled-order',
      occurredAt: observedAt,
    }
    const partialOrder: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId,
      brokerOrderId: accepted.brokerOrderId ?? 'single-partial-canceled-order',
      clientOrderId: fixture.intent.clientOrderId,
      intentId: fixture.intent.intentId,
      symbol: fixture.intent.symbol,
      side: fixture.intent.side,
      orderType: fixture.intent.orderType,
      timeInForce: fixture.intent.timeInForce,
      quantityAtoms: fixture.intent.quantityAtoms,
      filledQuantityAtoms: '1000',
      status: OrderStatus.Canceled,
      observedAt,
    }
    const restrictions: string[] = []

    const step = await prepareStoredExecutionStep(fixture, record, accepted, observedAt, {
      onRestriction: (reason) => restrictions.push(reason),
      reconciledOrders: [partialOrder],
    })

    expect(step).toEqual({ _tag: 'Wait', observedAt, waitReason: 'reconciliation-not-later' })
    expect(restrictions).toHaveLength(0)
    expect(executionCycleHasFilledIntent({ intents: [record.intent], orders: [partialOrder] })).toBe(true)

    const closeExpiresAt = utcInstantFromEpochMillis(Date.parse(observedAt) + 120_000)
    const closeRestrictions: string[] = []
    const closeStep = await prepareStoredExecutionStep(fixture, record, accepted, observedAt, {
      onRestriction: (reason) => closeRestrictions.push(reason),
      input: {
        ...fixture.input,
        mutationPhase: 'CLOSE',
        executionCycleCloseSubmitCutoffAt: closeExpiresAt,
        executionCycleCloseExpiresAt: closeExpiresAt,
      },
      reconciledOrders: [partialOrder],
      document: { ...fixture.document, submissionCutoffAt: closeExpiresAt, expiresAt: closeExpiresAt },
    })

    expect(closeStep).toEqual({ _tag: 'Wait', observedAt, waitReason: 'intent-unsuccessful' })
    expect(closeRestrictions).toHaveLength(1)
  })

  test('completes a filled PAPER cycle after a later exact post-cutoff reconciliation', async () => {
    const fixture = await executionLifecycleFixture()
    const terminalAt = utcInstantFromEpochMillis(Date.parse(fixture.document.submissionCutoffAt) + 1_000)
    const reconciledLaterAt = utcInstantFromEpochMillis(Date.parse(terminalAt) + 1_000)
    const record = storedIntent(fixture.intent, IntentState.Terminal, terminalAt, TerminalOutcome.Filled)
    const accepted: MutationEvent = {
      schemaVersion: 'bayn.paper-mutation-event.v1',
      eventId: '7'.repeat(64),
      mutationId: '8'.repeat(64),
      intentId: fixture.intent.intentId,
      sequence: 2,
      operation: MutationOperation.Submit,
      eventType: MutationEventType.SubmitAccepted,
      requestHash: '9'.repeat(64),
      consistencyDelayMs: 1_000,
      brokerOrderId: 'filled-past-cutoff',
      occurredAt: terminalAt,
    }

    const step = await prepareStoredExecutionStep(fixture, record, accepted, reconciledLaterAt)

    expect(step).toEqual({ _tag: 'Complete', observedAt: reconciledLaterAt })
    const completion = Result.getOrThrow(decideCompletion(fixture.boundCycle, CycleState.Completed, reconciledLaterAt))
    if (completion._tag !== 'VerifyDecision') return expect.unreachable('PAPER completion must verify')
    expect(Result.isFailure(validateCompletionDocument(completion, [fixture.document]))).toBe(true)
    expect(Result.isSuccess(validateCompletionDocument(completion, [fixture.document], true))).toBe(true)
  })
})

test('reads the execution closure once without weakening completion evidence', async () => {
  const fixture = await executionLifecycleFixture()
  const services = makeExactReconciliationServices(Authority.Execution)
  const at = utcInstantFromEpochMillis(Date.parse(cycle.window.executionCloseAt) - 239_000)
  let closureReads = 0
  const forbidden = () => Effect.die(new Error('flat close must not create a plan or broker mutation'))
  const store: CycleStoreShape = cycleStoreFixture({
    readOldestUnfinished: () => Effect.succeed(Option.some(fixture.boundCycle)),
    readDecisionDocument: () => Effect.succeed(Option.some(fixture.document)),
  })
  const records = fixture.intents.map((intent, index) => {
    const decision = fixture.document.deltaRisk[index]?.evaluation.decision
    if (decision === undefined) throw new Error('fixture intent lacks its risk decision')
    const record = storedIntent(intent, IntentState.Terminal, evaluatedAt, TerminalOutcome.Filled)
    return { ...record, intent: { ...record.intent, riskDecisionId: decision.decisionId }, decision }
  })
  const result = await Effect.runPromise(
    atTestTime(Date.parse(at), () =>
      Effect.exit(
        runRecoveryFirstCyclePass(
          {
            ...fixture.input,
            executionCycleClosureStore: {
              read: () =>
                Effect.sync(() => {
                  closureReads += 1
                  return Option.none()
                }),
              readLatestReplan: forbidden,
              bind: forbidden,
              bindReplan: forbidden,
              containsIntent: forbidden,
            },
          },
          fixture.policy,
          {
            cycleBindingId: cycle.identity.qualificationRunId,
            accountId,
            strategyName: 'jev',
            strategyProtocolHash: fixture.preparation.strategyProtocolHash,
            executionPolicy: fixture.preparation.executionPolicy,
            nextEntryWindowReadiness: () => Effect.succeed(Option.none()),
            buildDecision: forbidden,
            buildDecisionEvidence: forbidden,
          },
          { read: Effect.succeed(reconciliationResultAt(at)), refresh: Effect.succeed(reconciliationResultAt(at)) },
          { _tag: 'Mutation', executionProgram: fixture.input.executionProgram },
        ),
      ),
    ).pipe(
      Effect.provideService(CycleStore, store),
      Effect.provideService(BrokerRead, services.brokerRead),
      withFixtureIntentStore({
        ...noProtection,
        read: (id) => Effect.succeed(Option.fromUndefinedOr(records.find((record) => record.intent.intentId === id))),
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
  expect(closureReads).toBe(1)
  expect(Exit.isFailure(result)).toBe(true)
  if (Exit.isSuccess(result)) throw new Error('missing completion evidence must fail closed')
  expect(Option.getOrThrow(Cause.findErrorOption(result.cause))).toMatchObject({
    _tag: 'CycleRunnerError',
    message: 'cycle completion requires its exact durable decision evidence',
  })
})

test('settles the committed close after native protection observes a flat account', async () => {
  const fixture = await executionLifecycleFixture()
  const services = makeExactReconciliationServices(Authority.Execution)
  const at = utcInstantFromEpochMillis(Date.parse(fixture.boundCycle.window.executionCloseAt) - 239_000)
  const position: Position = heldPosition({ symbol: fixture.intent.symbol, observedAt: at })
  const forbidden = () => Effect.die('settling a filled close cannot submit, cancel or create another plan')
  const records = new Map(
    fixture.intents.map((intent, index) => {
      const decision = fixture.document.deltaRisk[index]?.evaluation.decision
      if (decision === undefined) throw new Error('missing entry risk decision')
      return [
        intent.intentId,
        {
          ...storedIntent(
            { ...intent, riskDecisionId: decision.decisionId },
            IntentState.Terminal,
            at,
            TerminalOutcome.Filled,
          ),
          decision,
        },
      ] as const
    }),
  )
  let completionEvidence = false
  let finished = 0
  const recovered: string[] = []
  const store: CycleStoreShape = cycleStoreFixture({
    readOldestUnfinished: () => Effect.succeed(Option.some(fixture.boundCycle)),
    readDecisionDocument: () =>
      Effect.succeed(
        Option.some(
          attachCycleDecisionStoreEvidence(fixture.document, {
            executionCompletionEvidenceMatches: completionEvidence,
            executionGenerationIsSuperseded: false,
          }),
        ),
      ),
    finish: (_id, state, observedAt) =>
      Effect.sync(() => {
        finished += 1
        return { cycle: { ...fixture.boundCycle, state, updatedAt: observedAt, terminalAt: observedAt }, changed: true }
      }),
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(at))
      const close = (yield* prepareClosingExecutionCycleDecision({
        input: fixture.input,
        preparation: fixture.preparation,
        policy: fixture.policy,
        cycle: fixture.boundCycle,
        entryDocument: fixture.document,
        reconcile: Effect.succeed(reconciliationResultAt(at, 0, 0, [position])),
        closeExpiresAt: fixture.boundCycle.window.executionCloseAt,
      })).document
      const target = close.targetPlan.intentTargets[0]
      const risk = close.deltaRisk[0]
      if (target === undefined || risk === undefined) throw new Error('missing close intent')
      const intent = yield* planExecutionIntent(
        {
          schemaVersion: 'bayn.intent-plan.v3',
          ...target,
          notionalLimitMicros: risk.notionalLimitMicros,
          limitPriceMicros: risk.limitPriceMicros,
          createdAt: close.createdAt,
        },
        {
          authority: {
            schemaVersion: 'bayn.paper-authority.v1',
            generationHash,
            maximum: Authority.Execution,
            effective: Authority.Execution,
            kill: KillState.Clear,
            version: 1,
            updatedAt: at,
          },
        },
      )
      records.set(intent.intentId, {
        ...storedIntent(
          { ...intent, riskDecisionId: risk.evaluation.decision.decisionId },
          IntentState.Acknowledged,
          at,
        ),
        decision: risk.evaluation.decision,
      })
      const closure = yield* Effect.fromResult(
        makeExecutionCycleClosure({
          schemaVersion: 'bayn.paper-cycle-closure.v1',
          cycleId: fixture.boundCycle.identity.cycleId,
          entryDecisionHash: fixture.document.contentHash,
          document: close,
          createdAt: close.createdAt,
          expiresAt: close.expiresAt,
        }),
      )
      const accepted: MutationEvent = acceptedSubmit(intent, 'filled-close', at, {
        eventId: '6'.repeat(64),
        mutationId: '7'.repeat(64),
      })
      const order: Order = {
        schemaVersion: 'bayn.order.v3',
        accountId,
        brokerOrderId: 'filled-close',
        clientOrderId: intent.clientOrderId,
        intentId: intent.intentId,
        symbol: intent.symbol,
        side: intent.side,
        orderType: intent.orderType,
        timeInForce: intent.timeInForce,
        quantityAtoms: intent.quantityAtoms,
        filledQuantityAtoms: intent.quantityAtoms,
        limitPriceMicros: intent.limitPriceMicros,
        status: OrderStatus.Filled,
        observedAt: at,
      }
      const program: ExecutionProgram = {
        ...sandboxExecutionProgram(),
        recover: (id, operation) =>
          Effect.sync(() => {
            expect(operation).toBe(MutationOperation.Submit)
            recovered.push(id)
            records.set(id, {
              ...storedIntent(
                { ...intent, riskDecisionId: risk.evaluation.decision.decisionId },
                IntentState.Terminal,
                at,
                TerminalOutcome.Filled,
              ),
              decision: risk.evaluation.decision,
            })
            return { ...accepted, eventId: '9'.repeat(64), sequence: 3, eventType: MutationEventType.RecoveryFound }
          }),
      }
      const facts = reconciliationResultAt(at, 0, 0, [], [order])
      const advance = runRecoveryFirstCyclePass(
        {
          ...fixture.input,
          executionCycleClosureStore: {
            read: () => Effect.succeed(Option.some(closure)),
            readLatestReplan: () => Effect.succeed(Option.none()),
            bind: forbidden,
            bindReplan: forbidden,
            containsIntent: forbidden,
          },
        },
        fixture.policy,
        {
          cycleBindingId: fixture.boundCycle.identity.qualificationRunId,
          accountId,
          strategyName: 'jev',
          strategyProtocolHash: fixture.preparation.strategyProtocolHash,
          executionPolicy: fixture.preparation.executionPolicy,
          nextEntryWindowReadiness: () => Effect.succeed(Option.none()),
          buildDecision: forbidden,
          buildDecisionEvidence: forbidden,
        },
        { read: Effect.succeed(facts), refresh: Effect.succeed(facts) },
        { _tag: 'Mutation', executionProgram: program },
      ).pipe(
        withFixtureIntentStore({
          ...noProtection,
          commitClosing: forbidden,
          read: (id) => Effect.succeed(Option.fromUndefinedOr(records.get(id))),
        }),
        withFixtureMutationStore({
          latest: (id, operation) =>
            Effect.succeed(id === intent.intentId && operation === MutationOperation.Submit ? accepted : undefined),
        }),
      )
      yield* TestClock.adjust(2_000)
      expect(yield* advance).toMatchObject({ _tag: 'PostMutationReconciliation' })
      expect(recovered).toEqual([intent.intentId])
      expect(finished).toBe(0)
      expect(yield* advance).toMatchObject({ action: 'WAITING', waitReason: 'COMPLETION_EVIDENCE_PENDING' })
      expect(finished).toBe(0)
      completionEvidence = true
      expect(yield* advance).toMatchObject({ action: 'COMPLETED', cycle: { state: CycleState.Completed } })
      expect(finished).toBe(1)
      expect(recovered).toEqual([intent.intentId])
    }).pipe(
      Effect.provideService(CycleStore, store),
      withExecutionStores(services.executionStore),
      Effect.provideService(WriterFence, services.writerFence),
      (effect) => provideDecisionServices(effect, calendarRead([])),
      Effect.provide(TestClock.layer()),
    ),
  )
})

// Native orders remain owned by the same account controller, including after an entry parent settles.
test.each(['known', 'unknown', 'publication', 'filled', 'unaccounted'] as const)(
  'native protection resolves cancellation or a completed disposal: %s',
  async (mode) => {
    const unknown = mode === 'unknown'
    const publication = mode === 'publication'
    const flat = mode === 'filled' || mode === 'unaccounted'
    const fixture = await executionLifecycleFixture()
    const observedAt = utcInstantFromEpochMillis(Date.parse(fixture.document.createdAt) + 1_000)
    const decision = fixture.document.strategyDecision
    if (decision?.schemaVersion !== 'bayn.jev-entry-target.v7') throw new Error('Entry fixture required')
    const levels = decision.exitPolicy.plans[fixture.intent.symbol]?.levels
    if (levels === undefined) throw new Error('Bound strategy prices required')
    const intent = await Effect.runPromise(
      planExecutionIntent(
        {
          schemaVersion: 'bayn.intent-plan.v3',
          strategyName: 'jev',
          cycleId: fixture.intent.cycleId,
          decisionHash: fixture.intent.decisionHash,
          policyHash: fixture.intent.policyHash,
          accountId,
          symbol: fixture.intent.symbol,
          quantityAtoms: fixture.intent.quantityAtoms,
          timeInForce: TimeInForce.Day,
          side: OrderSide.Sell,
          orderType: OrderType.StopLimit,
          limitPriceMicros: levels.stopLimitPriceMicros,
          notionalLimitMicros: String(
            (BigInt(fixture.intent.quantityAtoms) * BigInt(levels.stopLimitPriceMicros)) / 1_000_000_000n,
          ),
          protection: {
            _tag: 'StopLimit',
            stopPriceMicros: levels.stopPriceMicros,
            entryDecisionHash: fixture.document.contentHash,
          },
          createdAt: observedAt,
        },
        {
          authority: {
            schemaVersion: 'bayn.paper-authority.v1',
            generationHash,
            maximum: Authority.Execution,
            effective: Authority.Execution,
            kill: KillState.Clear,
            version: 1,
            updatedAt: observedAt,
          },
        },
      ),
    )
    const held = flat
      ? storedIntent(intent, IntentState.Terminal, observedAt, TerminalOutcome.Filled)
      : storedIntent(intent, IntentState.Acknowledged, observedAt)
    const root = storedIntent(fixture.intent, IntentState.Terminal, observedAt, TerminalOutcome.Filled)
    const order: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId,
      brokerOrderId: 'known-protective-order',
      clientOrderId: intent.clientOrderId,
      intentId: intent.intentId,
      symbol: intent.symbol,
      side: OrderSide.Sell,
      orderType: OrderType.StopLimit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: intent.quantityAtoms,
      filledQuantityAtoms: flat ? intent.quantityAtoms : '0',
      limitPriceMicros: intent.limitPriceMicros,
      stopPriceMicros: levels.stopPriceMicros,
      status: flat ? OrderStatus.Filled : OrderStatus.New,
      observedAt,
    }
    const submit: MutationEvent = {
      schemaVersion: 'bayn.paper-mutation-event.v1',
      eventId: '6'.repeat(64),
      mutationId: '7'.repeat(64),
      intentId: intent.intentId,
      sequence: 2,
      operation: MutationOperation.Submit,
      eventType: MutationEventType.SubmitAccepted,
      requestHash: '8'.repeat(64),
      consistencyDelayMs: 1_000,
      brokerOrderId: order.brokerOrderId,
      occurredAt: observedAt,
    }
    const calls: string[] = []
    const program = {
      ...sandboxExecutionProgram(),
      cancelProtectionOrder: (owner: string, brokerOrderId: string) =>
        Effect.gen(function* () {
          calls.push(`${owner}:${brokerOrderId}`)
          if (unknown)
            return yield* new BrokerMutationError({
              operation: MutationOperation.Cancel,
              failure: MutationFailure.Unknown,
              outcome: MutationOutcome.Unknown,
              message: 'injected ambiguous cancellation',
            })
          return {
            _tag: 'Accepted',
            phase: publication ? 'Durable' : 'Fresh',
            receipt: {
              command: { intentId: owner, accountId, brokerOrderId, requestedAt: observedAt },
              requestHash: 'a'.repeat(64),
              evidence: {
                requestId: 'native-protection-cancel-test',
                status: 204,
                contentHash: 'b'.repeat(64),
                observedAt,
              },
            },
          } as const
        }),
    }
    const result = await Effect.runPromise(
      atTestTime(Date.parse(observedAt), () =>
        advancePositionProtection({
          input: fixture.input,
          cycle: fixture.boundCycle,
          document: fixture.document,
          protocol: currentIntradayProtocol,
          policy: fixture.policy,
          reconciliation: (() => {
            const facts = reconciliationResultAt(observedAt, 0, 0, [], [order])
            return mode !== 'unaccounted'
              ? facts
              : { ...facts, report: { ...facts.report, metrics: { ...facts.report.metrics, accountingExact: false } } }
          })(),
          capability: { _tag: 'Mutation', executionProgram: program },
          closeDue: false,
          closeExpiresAt: fixture.boundCycle.window.executionCloseAt,
        }),
      ).pipe(
        withFixtureIntentStore({
          read: (id) => Effect.succeed(Option.some(id === intent.intentId ? held : root)),
          protectionForCycle: () => Effect.succeed([held]),
        }),
        withFixtureMutationStore({
          latest: (_id, operation) => Effect.succeed(operation === MutationOperation.Submit ? submit : undefined),
        }),
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )
    if (flat) {
      expect(result).toEqual({
        _tag: 'Step',
        step:
          mode === 'filled'
            ? { _tag: 'Complete', observedAt }
            : { _tag: 'Wait', observedAt, waitReason: 'PROTECTION_AWAITING_RECONCILIATION' },
      })
      expect(calls).toEqual([])
    } else if (unknown) {
      expect(result).toEqual({
        _tag: 'Step',
        step: { _tag: 'Wait', observedAt, waitReason: 'PROTECTION_CANCEL_PENDING' },
      })
      expect(calls).toEqual([`${intent.intentId}:${order.brokerOrderId}`])
    } else if (publication) {
      expect(result).toEqual({
        _tag: 'Step',
        step: { _tag: 'Wait', observedAt, waitReason: 'PROTECTION_PUBLICATION_PENDING' },
      })
      expect(calls).toEqual([`${intent.intentId}:${order.brokerOrderId}`])
    } else {
      expect(result).toMatchObject({
        _tag: 'PostMutationReconciliation',
        delayMs: mutationConsistencyDelayMs,
        protectionReleaseCycleId: fixture.boundCycle.identity.cycleId,
      })
      expect(calls).toEqual([`${intent.intentId}:${order.brokerOrderId}`])
    }
  },
)

test.each(['wide-iex-armed', 'gap-armed', 'timed', 'wide-iex-absent', 'midday-native', 'midday-rejected'] as const)(
  'advancePositionProtection preserves native exits at the strategy boundary: %s',
  async (scenario) => {
    const fixture = await executionLifecycleFixture()
    const observedAt = utcInstantFromEpochMillis(
      Date.parse(fixture.document.createdAt) + (scenario === 'timed' ? 44 * 60_000 + 30_000 : 1_000),
    )
    const decision = fixture.document.strategyDecision
    if (decision?.schemaVersion !== 'bayn.jev-entry-target.v7') throw new Error('Entry fixture required')
    const symbol = fixture.intent.symbol
    const plan = decision.exitPolicy.plans[symbol]
    const levels = plan?.levels
    if (plan === undefined || levels === undefined) throw new Error('Bound strategy prices required')
    const rejected = scenario === 'midday-rejected'
    const midday = scenario === 'midday-native' || rejected
    const armed = scenario !== 'wide-iex-absent' && !rejected
    const intent = await Effect.runPromise(
      planExecutionIntent(
        {
          schemaVersion: 'bayn.intent-plan.v3',
          strategyName: 'jev',
          cycleId: fixture.intent.cycleId,
          decisionHash: fixture.intent.decisionHash,
          policyHash: fixture.intent.policyHash,
          accountId,
          symbol,
          quantityAtoms: fixture.intent.quantityAtoms,
          timeInForce: TimeInForce.Day,
          side: OrderSide.Sell,
          orderType: OrderType.Limit,
          limitPriceMicros: levels.profitLimitPriceMicros,
          notionalLimitMicros: String(
            (BigInt(fixture.intent.quantityAtoms) * BigInt(levels.profitLimitPriceMicros)) / 1_000_000_000n,
          ),
          protection: {
            _tag: 'Oco',
            stopPriceMicros: levels.stopPriceMicros,
            stopLimitPriceMicros: levels.stopLimitPriceMicros,
            profitLimitPriceMicros: levels.profitLimitPriceMicros,
            entryDecisionHash: fixture.document.contentHash,
          },
          createdAt: observedAt,
        },
        {
          authority: {
            schemaVersion: 'bayn.paper-authority.v1',
            generationHash,
            maximum: Authority.Execution,
            effective: Authority.Execution,
            kill: KillState.Clear,
            version: 1,
            updatedAt: observedAt,
          },
        },
      ),
    )
    const held = rejected
      ? storedIntent(intent, IntentState.Terminal, observedAt, TerminalOutcome.Rejected)
      : storedIntent(intent, IntentState.Acknowledged, observedAt)
    const root = storedIntent(fixture.intent, IntentState.Terminal, observedAt, TerminalOutcome.Filled)
    const entryOrder: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId,
      brokerOrderId: 'armed-entry-broker',
      clientOrderId: fixture.intent.clientOrderId,
      intentId: fixture.intent.intentId,
      symbol,
      side: OrderSide.Buy,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: fixture.intent.quantityAtoms,
      filledQuantityAtoms: fixture.intent.quantityAtoms,
      limitPriceMicros: fixture.intent.limitPriceMicros,
      status: OrderStatus.Filled,
      observedAt,
    }
    const order: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId,
      brokerOrderId: 'armed-stop-order',
      clientOrderId: intent.clientOrderId,
      intentId: intent.intentId,
      symbol,
      side: OrderSide.Sell,
      orderType: OrderType.StopLimit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: intent.quantityAtoms,
      filledQuantityAtoms: '0',
      limitPriceMicros: levels.stopLimitPriceMicros,
      stopPriceMicros: levels.stopPriceMicros,
      status: OrderStatus.New,
      observedAt,
    }
    const targetOrder: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId,
      brokerOrderId: 'armed-target-order',
      clientOrderId: `${intent.clientOrderId}-tp`,
      intentId: intent.intentId,
      symbol,
      side: OrderSide.Sell,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: intent.quantityAtoms,
      filledQuantityAtoms: '0',
      limitPriceMicros: levels.profitLimitPriceMicros,
      status: OrderStatus.New,
      observedAt,
    }
    const entryPriceMicros = BigInt(fixture.intent.limitPriceMicros)
    const positionNotionalMicros = (
      (BigInt(fixture.intent.quantityAtoms) * entryPriceMicros) /
      1_000_000_000n
    ).toString()
    const position: Position = heldPosition({
      symbol,
      quantityAtoms: fixture.intent.quantityAtoms,
      averageEntryPriceMicros: entryPriceMicros.toString(),
      costBasisMicros: positionNotionalMicros,
      marketPriceMicros: entryPriceMicros.toString(),
      marketValueMicros: positionNotionalMicros,
      observedAt,
    })
    const reconciled = reconciliationResultAt(
      observedAt,
      0,
      0,
      [position],
      armed ? [entryOrder, order, targetOrder] : [entryOrder],
      rejected ? Authority.Observe : Authority.Execution,
    )
    const authority = reconciled.riskContext.authority
    if (authority === null) throw new Error('Expected authority in exact reconciliation')
    const reconciliation = rejected
      ? {
          ...reconciled,
          riskContext: {
            ...reconciled.riskContext,
            authority: {
              ...authority,
              reason: 'Bayn execution cycle loop restricted effective authority: submit rejected',
            },
          },
        }
      : reconciled
    const entryFillPriceAtoms = (entryPriceMicros * 1_000n).toString()
    const portfolio = Result.getOrThrow(
      decodeJevPortfolio({
        purpose: JevPurpose.Manage,
        brokerState: reconciliation.brokerState,
        entryDecisionHash: fixture.document.contentHash,
        exitPolicy: decision.exitPolicy,
        protectionIntentIds: armed ? [intent.intentId] : [],
        exitRequestedAt: rejected ? observedAt : null,
        profitExitRequested: false,
        entryIntentIds: [fixture.intent.intentId],
        entryFills: [
          {
            schemaVersion: 'bayn.fill.v2',
            accountId,
            fillId: 'armed-entry-fill',
            brokerOrderId: 'armed-entry-broker',
            clientOrderId: fixture.intent.clientOrderId,
            intentId: fixture.intent.intentId,
            symbol,
            side: OrderSide.Buy,
            quantityAtoms: fixture.intent.quantityAtoms,
            priceAtoms: entryFillPriceAtoms,
            feeMicros: '0',
            occurredAt: fixture.document.createdAt,
          },
        ],
        entryInventoryDebit: {
          quantityAtoms: '0',
          costBasisMicros: '0',
        },
        protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
      }),
    )
    if (portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
    const submit: MutationEvent = {
      schemaVersion: 'bayn.paper-mutation-event.v1',
      eventId: '6'.repeat(64),
      mutationId: '7'.repeat(64),
      intentId: intent.intentId,
      sequence: 2,
      operation: MutationOperation.Submit,
      eventType: MutationEventType.SubmitAccepted,
      requestHash: '8'.repeat(64),
      consistencyDelayMs: 1_000,
      brokerOrderId: order.brokerOrderId,
      occurredAt: observedAt,
    }
    const { brokerOrderId: _rejectedOrderId, ...submitWithoutOrder } = submit
    const latestSubmit: MutationEvent | undefined = rejected
      ? { ...submitWithoutOrder, eventType: MutationEventType.SubmitRejected }
      : armed
        ? submit
        : undefined
    const stopPrice = Number(levels.stopPriceMicros) / 1_000_000
    const quotesRange =
      scenario === 'gap-armed' || scenario === 'midday-native'
        ? { bidPrice: stopPrice - 0.15, askPrice: stopPrice - 0.05 }
        : { bidPrice: stopPrice - 0.15, askPrice: stopPrice + 0.15 }
    const marketData = {
      ...fixture.input.intradayMarketData,
      loadSnapshot: (query: Parameters<typeof fixture.input.intradayMarketData.loadSnapshot>[0]) =>
        Effect.sync(() => {
          const raw = makeIntradayMomentumTestSnapshot(
            currentIntradayProtocol,
            { ...query, archiveWatermarks: [] },
            {
              [symbol]: -0.02,
            },
          )
          return streamingFixtureFromRaw(
            {
              ...raw,
              quotes: raw.quotes.map((quote) => ({
                ...quote,
                ...quotesRange,
                eventAt: observedAt,
                ingestedAt: observedAt,
              })),
            },
            query,
          ).snapshot
        }),
    }
    const calls: string[] = []
    let replacement: typeof intent | undefined
    const program = {
      ...sandboxExecutionProgram(),
      cancelProtectionOrder: (owner: string, brokerOrderId: string, target?: { readonly reason: JevExitReason }) =>
        Effect.sync(() => {
          if (scenario === 'timed') expect(target?.reason).toBe(JevExitReason.MaximumHold)
          calls.push(`${owner}:${brokerOrderId}`)
          return {
            _tag: 'Accepted',
            phase: 'Fresh',
            receipt: {
              command: { intentId: owner, accountId, brokerOrderId, requestedAt: observedAt },
              requestHash: 'a'.repeat(64),
              evidence: {
                requestId: 'iex-stop-guard-cancel',
                status: 204,
                contentHash: 'b'.repeat(64),
                observedAt,
              },
            },
          } as const
        }),
    }
    const document: typeof fixture.document = midday
      ? {
          ...fixture.document,
          // Exercise the interpreter with the same sealed protection facts and the midday target discriminator.
          strategyDecision: {
            ...decision,
            schemaVersion: 'bayn.intraday-alpha-target.v2',
            phase: IntradayAlphaPhase.MiddayReversion,
            exitPolicy: {
              ...decision.exitPolicy,
              plans: {
                ...decision.exitPolicy.plans,
                AAPL: { ...plan, levels: { ...levels, symbol: 'AAPL' } },
              },
            },
          } as unknown as NonNullable<typeof fixture.document.strategyDecision>,
        }
      : fixture.document
    const result = await Effect.runPromise(
      atTestTime(Date.parse(observedAt), () =>
        advancePositionProtection({
          input: { ...fixture.input, intradayMarketData: marketData },
          cycle: fixture.boundCycle,
          document,
          protocol: currentIntradayProtocol,
          policy: fixture.policy,
          reconciliation,
          capability: { _tag: rejected ? 'CloseOnly' : 'Mutation', executionProgram: program },
          closeDue: false,
          closeExpiresAt: fixture.boundCycle.window.executionCloseAt,
        }),
      ).pipe(
        withFixtureIntentStore({
          read: (id) => Effect.succeed(Option.some(id === intent.intentId ? held : root)),
          protectionForCycle: () => Effect.succeed(armed || rejected ? [held] : []),
          commitClosing: (planned, risk) =>
            Effect.sync(() => {
              replacement = planned
              return {
                record: storedIntent({ ...planned, riskDecisionId: risk.decisionId }, IntentState.Approved, observedAt),
                deduplicated: false,
              }
            }),
        }),
        withFixtureMutationStore({
          latest: (_id, operation) => Effect.succeed(operation === MutationOperation.Submit ? latestSubmit : undefined),
        }),
        Effect.provideService(JevPositionStore, { read: () => Effect.succeed(portfolio) }),
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )
    if (rejected) {
      expect(result).toMatchObject({
        _tag: 'Step',
        step: { _tag: 'Execute', action: 'SUBMIT', intentId: replacement?.intentId },
      })
      expect(replacement).toMatchObject({
        symbol,
        quantityAtoms: position.quantityAtoms,
        protection: { _tag: 'Oco', entryDecisionHash: document.contentHash },
      })
      expect(replacement?.intentId).not.toBe(intent.intentId)
      expect(calls).toEqual([])
      return
    }
    if (scenario === 'midday-native') {
      expect(result).toEqual({ _tag: 'Step', step: { _tag: 'Wait', observedAt, waitReason: 'JEV_POSITION_HELD' } })
      expect(calls).toEqual([])
      return
    }
    if (scenario === 'wide-iex-armed') {
      expect(result).toEqual({
        _tag: 'Step',
        step: {
          _tag: 'Wait',
          observedAt,
          waitReason: 'JEV_POSITION_HELD',
          maximumHoldDueAt: jevMaximumHoldDueAt(fixture.document.createdAt, decision.exitPolicy.maximumHoldingMinutes),
          maximumHoldExitAt: utcInstantFromEpochMillis(Date.parse(fixture.document.createdAt) + 44 * 60_000 + 30_000),
          maximumHoldEvaluatedAt: observedAt,
        },
      })
      expect(calls).toEqual([])
    } else if (scenario === 'gap-armed' || scenario === 'timed') {
      expect(result).toMatchObject({
        _tag: 'PostMutationReconciliation',
        delayMs: mutationConsistencyDelayMs,
        protectionReleaseCycleId: fixture.boundCycle.identity.cycleId,
      })
      expect(calls).toEqual([`${intent.intentId}:armed-target-order`])
    } else {
      expect(result).toMatchObject({ _tag: 'Ready', exitTarget: { reason: JevExitReason.ProtectiveStop } })
      expect(calls).toEqual([])
    }
  },
)
