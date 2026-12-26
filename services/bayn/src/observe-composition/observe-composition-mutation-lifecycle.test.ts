import { atTestTime } from '../effect-test-support'
import {
  cycleStoreFixture,
  intentStoreFixture,
  mutationStoreFixture,
  noProtection,
  withFixtureMutationStore,
} from '../testing/execution-stores.test-support'
import { CandidateObservationStore } from './candidate-observation'
import { streamingFixtureFromRaw, fixtureStreamingReference } from '../testing/streaming-market-fixture'
import { describe, expect, test } from 'bun:test'
import { Clock, Effect, Option, Result } from 'effect'
import { TestClock } from 'effect/testing'
import { fixtureProtocol, fixtureRuntime } from '../testing/runtime-fixtures'
import { JevBatchStore } from '../jev/batch-evaluation'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { nativeJevBatchResult, nativeJevDecisionEvidence } from '../jev/native.test-support'
import { makeJevDefinition } from '../jev/decision'
import { candidateJevProtocolV59Document, jevBehaviorHash } from '../jev/protocol'
import {
  AssetClass,
  BrokerRead,
  OrderClass,
  OrderSide as RawOrderSide,
  OrderStatus as RawOrderStatus,
  OrderType as RawOrderType,
  type Order as RawBrokerOrder,
} from '../broker/alpaca/model'
import { observationUnavailable } from '../broker/alpaca/observed-snapshot'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import { orderRequestBody } from '../broker/alpaca-mutations/decisions'
import { CycleTerminalReason } from '../cycle/model'
import { CycleStore, CycleStoreError, type CycleStoreShape } from '../cycle/store/model'
import { AuthorityRestrictionStore, type AuthorityRestrictionStoreShape } from '../db/execution-store/contract'
import { operationalError, retryableOperationalError } from '../errors'
import { IntentStore, type IntentStoreService, type StoredIntent } from '../execution/intents/domain'
import type { BlockedCycleIntentStoreShape } from '../execution/intents/blocked-cycle'
import { MutationEventType, MutationStore, type MutationEvent } from '../execution/mutations/model'
import type { ExecutionProgram } from '../execution/runtime-program'
import { WriterFence, type WriterFenceService } from '../execution/writer-fence'
import { canonicalHashV1Result } from '../hash'
import { makeJevMarketTestSnapshot as makeIntradayMomentumTestSnapshot } from '../testing/jev-market-fixture'
import { buildMutationShadowCycleDecision, selectClosingSymbolPass } from './decision-builder'
import {
  countOpenPositions,
  decidePendingMutationObservation,
  decideExecutionPhaseCompletion,
  decideExecutionIntentTerminalDisposition,
  decidePreparedMutationIntent,
  decidePreparedCloseIntentAdmission,
  decidePreparedMutationIntentAdmission,
  decidePreparedMutationRecovery,
  decideMutationIntentSettlement,
  expiredExecutionPlanTerminalReason,
  mutationRecoveryIsDue,
  mutationIntentReconciliationDelayMs,
  executionPendingEntryExpiresAt,
  executionSubmitExpiresAt,
  v59RestingDayEntryWorkingWindowMs,
} from './mutation-decisions'
import { prepareExpiredEntryCancellation } from './mutation-intent-interpreter'
import {
  blockedEntryRequiresCloseOnlyContainment,
  decideReconciledExecutionCycleCompletion,
  decideReconciledExecutionCycleTerminalization,
  isExecutionCycleReconciledFlat,
  prepareNextMutationIntent,
  terminalizeBlockedExecutionCycle,
  recoverBoundExecutionContext,
} from './execution-cycle'
import { executePreparedMutationCycleStep } from './execution-cycle/bound-execution'
import { executeMutationIntent } from './mutation-interpreter'
import {
  Authority,
  IntentState,
  OrderSide,
  OrderStatus,
  OrderType,
  ReconciliationStatus,
  TerminalOutcome,
  TimeInForce,
  type Intent,
  type Order,
} from '../execution/contracts'
import type { Policy } from '../risk'
import { TargetPlanReason, TargetPlanStatus } from '../target-planner/index'
import { utcInstantFromEpochMillis } from '../time'
import {
  accountId,
  generationHash,
  evaluatedAt,
  withExecutionStores,
  unusedExecutionStores,
  withEmptyCandidateObservations,
  provideJevTestServices,
  currentIntradayProtocol,
  currentIntradayRuntime,
  cycle,
  acceptedSubmit,
  reconciliationResult,
  calendarRead,
  decisionBrokerRead,
  sandboxExecutionProgram,
  executionLifecycleFixture,
  reconciliationResultAt,
  storedIntent,
  prepareStoredExecutionStep,
} from './observe-composition-harness.test-support'

describe('OBSERVE runtime composition — mutation lifecycle', () => {
  test.each(['consumed', 'pending', 'source-unavailable', 'window-failure', 'mismatched-window', 'fresh'] as const)(
    'Jev entry observation admission preserves the source boundary: %s',
    async (mode) => {
      const calls = { signal: 0, pricing: 0, pending: 0, finish: 0, window: 0, record: 0, batch: 0 }
      const sourceFailure = retryableOperationalError({
        component: 'market-data',
        operation: 'snapshot',
        message: 'entry signal history unavailable',
      })
      const databaseFailure = operationalError({
        component: 'database',
        operation: 'window',
        message: 'entry window read failed',
      })
      const pendingEvidence = mode === 'pending' ? nativeJevDecisionEvidence() : null
      const policy = await Effect.runPromise(
        Effect.fromResult(strategyExecutionRiskPolicy(accountId, currentIntradayRuntime)),
      )
      const result = await Effect.runPromise(
        TestClock.setTime(Date.parse(evaluatedAt)).pipe(
          Effect.andThen(
            buildMutationShadowCycleDecision({
              authorityGenerationHash: generationHash,
              cycle,
              executionModel: currentIntradayProtocol.executionModel,
              policy,
              reconcile: Effect.succeed(reconciliationResult(generationHash, Authority.Execution)),
              strategy: currentIntradayRuntime,
              intradayMarketData: {
                check: Effect.void,
                verifyReference: fixtureStreamingReference,
                loadSnapshot: (query) =>
                  Effect.suspend(() => {
                    if (query.purpose === undefined) calls.signal += 1
                    else calls.pricing += 1
                    if (mode !== 'fresh' && mode !== 'mismatched-window') return Effect.fail(sourceFailure)
                    const loaded = streamingFixtureFromRaw(
                      makeIntradayMomentumTestSnapshot(
                        currentIntradayProtocol,
                        { ...query, archiveWatermarks: [] },
                        { NVDA: 0.02 },
                        10,
                      ),
                      query,
                    ).snapshot
                    return Effect.succeed(
                      mode === 'mismatched-window'
                        ? { ...loaded, manifest: { ...loaded.manifest, rangeEndAt: '2026-09-04T16:44:00.000Z' } }
                        : loaded,
                    )
                  }),
              },
            }).pipe(
              Effect.provideService(CandidateObservationStore, {
                record: () =>
                  Effect.sync(() => {
                    calls.record += 1
                  }),
                latestJevWindowEnd: () =>
                  Effect.suspend(() => {
                    calls.window += 1
                    return mode === 'window-failure'
                      ? Effect.fail(databaseFailure)
                      : Effect.succeed(mode === 'consumed' ? Option.some('2026-09-04T16:45:00.000Z') : Option.none())
                  }),
              }),
              Effect.provideService(JevBatchStore, {
                read: () => Effect.die('Unexpected batch read'),
                pending: () =>
                  Effect.sync(() => {
                    calls.pending += 1
                    return mode === 'pending' ? ['pending-entry'] : []
                  }),
                complete: () => Effect.die('Recovery fixture cannot complete new inference'),
                finish: () =>
                  Effect.suspend(() => {
                    calls.finish += 1
                    return pendingEvidence === null
                      ? Effect.die('Unexpected batch recovery')
                      : Effect.succeed({ plan: pendingEvidence.batchPlan, result: null })
                  }),
                begin: ({ plan, source: { payload: observation } }) =>
                  Clock.currentTimeMillis.pipe(
                    Effect.map((now) => {
                      expect(canonicalHashV1Result(observation)).toEqual(Result.succeed(plan.observationHash))
                      calls.batch += 1
                      return {
                        plan,
                        dispatches: [],
                        result: nativeJevBatchResult(plan, utcInstantFromEpochMillis(now), (symbol) =>
                          symbol === 'NVDA' ? true : false,
                        ),
                      }
                    }),
                  ),
              }),
              provideJevTestServices,
              Effect.provideService(BrokerRead, decisionBrokerRead(calendarRead([]))),
              Effect.result,
            ),
          ),
          Effect.provide(TestClock.layer()),
        ),
      )
      if (mode === 'fresh') {
        expect(Result.isSuccess(result)).toBe(true)
        expect(calls).toEqual({ signal: 1, pricing: 1, pending: 1, finish: 0, window: 1, record: 0, batch: 1 })
      } else {
        expect(Result.isFailure(result)).toBe(true)
        if (Result.isSuccess(result)) throw new Error('Expected entry observation to remain unavailable')
        if (mode === 'consumed' || mode === 'pending')
          expect(result.failure).toMatchObject({
            _tag: 'ObserveDecisionAwaitingSignal',
            readiness: { reason: mode === 'consumed' ? 'SIGNAL_WINDOW_OBSERVED' : 'DECISION_PENDING' },
          })
        else if (mode === 'mismatched-window')
          expect(result.failure).toMatchObject({
            cause: { message: 'Jev signal snapshot differs from its admitted window' },
          })
        else expect(result.failure).toBe(mode === 'window-failure' ? databaseFailure : sourceFailure)
        expect(calls).toEqual({
          signal: mode === 'source-unavailable' || mode === 'mismatched-window' ? 1 : 0,
          pricing: 0,
          pending: 1,
          finish: mode === 'pending' ? 1 : 0,
          window: mode === 'pending' ? 0 : 1,
          record: 0,
          batch: 0,
        })
      }
    },
  )

  test('recovers an unfinished intraday cycle only with the current source-controlled risk policy', async () => {
    const fixture = await executionLifecycleFixture()
    const currentProtocol = fixtureProtocol
    const currentDefinition = makeJevDefinition(currentProtocol)
    const currentStrategy = {
      definition: currentDefinition,
      provenance: {
        ...fixtureRuntime.provenance,
        strategy: {
          name: currentDefinition.name,
          behaviorHash: jevBehaviorHash,
          parameterHash: Result.getOrThrow(canonicalHashV1Result(currentDefinition.parameters)),
          parameterSchemaVersion: currentDefinition.parameters.schemaVersion,
        },
      },
    }
    const currentPolicy = await Effect.runPromise(
      Effect.fromResult(strategyExecutionRiskPolicy(accountId, currentStrategy)),
    )

    const recovered = await Effect.runPromise(
      recoverBoundExecutionContext(currentPolicy, fixture.boundCycle, fixture.document),
    )

    expect(recovered.preparation.executionModel).toEqual(currentProtocol.executionModel)
    expect(recovered.policy).toEqual(currentPolicy)
    expect(recovered.policy.allowedSymbols).toEqual([...currentProtocol.universe].sort())
  })

  test('defers causally noncanonical quote-bound entry holdings to close-only containment', () => {
    const blocked = (reason: TargetPlanReason) => ({ status: TargetPlanStatus.Blocked, reason })
    const strategyUniverse = currentIntradayProtocol.universe

    expect(
      blockedEntryRequiresCloseOnlyContainment(
        blocked(TargetPlanReason.ShortPositionNotAllowed),
        [{ symbol: 'AAPL', quantityAtoms: '-1000000000' }],
        ['AAPL'],
      ),
    ).toBe(true)
    expect(
      blockedEntryRequiresCloseOnlyContainment(
        blocked(TargetPlanReason.InputMismatch),
        [{ symbol: 'AAPL', quantityAtoms: '500000000' }],
        ['AAPL'],
      ),
    ).toBe(true)
    expect(
      blockedEntryRequiresCloseOnlyContainment(
        blocked(TargetPlanReason.IdentityMismatch),
        [{ symbol: 'XYZ', quantityAtoms: '1000000000' }],
        strategyUniverse,
      ),
    ).toBe(true)
    expect(
      blockedEntryRequiresCloseOnlyContainment(
        blocked(TargetPlanReason.InsufficientBuyLiquidity),
        [{ symbol: 'AAPL', quantityAtoms: '500000000' }],
        ['AAPL'],
      ),
    ).toBe(true)
    expect(
      blockedEntryRequiresCloseOnlyContainment(
        blocked(TargetPlanReason.InsufficientBuyLiquidity),
        [{ symbol: 'AAPL', quantityAtoms: '0' }],
        ['AAPL'],
      ),
    ).toBe(false)
    expect(
      blockedEntryRequiresCloseOnlyContainment(
        blocked(TargetPlanReason.InsufficientSellLiquidity),
        [{ symbol: 'AAPL', quantityAtoms: '1000000000' }],
        ['AAPL'],
      ),
    ).toBe(true)
    expect(
      blockedEntryRequiresCloseOnlyContainment(
        blocked(TargetPlanReason.InsufficientSellLiquidity),
        [{ symbol: 'AAPL', quantityAtoms: '0' }],
        ['AAPL'],
      ),
    ).toBe(false)
    expect(
      blockedEntryRequiresCloseOnlyContainment(
        blocked(TargetPlanReason.InputStale),
        [{ symbol: 'AAPL', quantityAtoms: '500000000' }],
        ['AAPL'],
      ),
    ).toBe(false)
    expect(
      blockedEntryRequiresCloseOnlyContainment(
        blocked(TargetPlanReason.InputMismatch),
        [{ symbol: 'AAPL', quantityAtoms: '1000000000' }],
        ['AAPL'],
      ),
    ).toBe(false)
  })

  test.each([
    ['whole', '1000000000', '2000000000'],
    ['fractional', '500000000', '250000000'],
  ])('closes external %s holdings before quote-bound in-universe holdings', (_kind, inUniverse, external) => {
    const positions = [
      { symbol: 'AAPL', quantityAtoms: inUniverse },
      { symbol: 'TSLA', quantityAtoms: external },
    ]

    expect(selectClosingSymbolPass(positions, ['AAPL'])).toEqual({
      kind: 'broker-position',
      symbols: ['TSLA'],
    })
    expect(
      selectClosingSymbolPass(
        positions.filter(({ symbol }) => symbol === 'AAPL'),
        ['AAPL'],
      ),
    ).toEqual({ kind: 'quote-bound', symbols: ['AAPL'] })
  })

  test('each recovery pass selects one instrument market before advancing to the remaining holdings', () => {
    const positions = ['TSLA', 'ETH/USD', 'BTC/USD', 'AAPL'].map((symbol) => ({
      symbol,
      quantityAtoms: '1000000000',
    }))
    expect(selectClosingSymbolPass(positions, ['AAPL'])).toEqual({
      kind: 'broker-position',
      symbols: ['BTC/USD', 'ETH/USD'],
    })
    expect(
      selectClosingSymbolPass(
        positions.filter(({ symbol }) => !symbol.includes('/')),
        ['AAPL'],
      ),
    ).toEqual({
      kind: 'broker-position',
      symbols: ['TSLA'],
    })
  })

  test('projects accepted nonterminal intents as one unresolved order for the next risk pass', () => {
    const intent: Intent = {
      schemaVersion: 'bayn.execution-intent.v5',
      intentId: '1'.repeat(64),
      authorityGenerationHash: generationHash,
      riskDecisionId: '2'.repeat(64),
      strategyName: 'risk-balanced-trend',
      cycleId: '3'.repeat(64),
      decisionHash: '4'.repeat(64),
      policyHash: '5'.repeat(64),
      accountId,
      clientOrderId: 'accepted-prior-intent',
      symbol: 'NVDA',
      side: OrderSide.Buy,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: '1000000000',
      notionalLimitMicros: '100010000',
      limitPriceMicros: '100010000',
      state: IntentState.Acknowledged,
      createdAt: evaluatedAt,
    }
    const accepted: MutationEvent = acceptedSubmit(intent, 'accepted-broker-order', evaluatedAt, {
      eventId: '6'.repeat(64),
      mutationId: '7'.repeat(64),
    })
    const decision = Result.getOrThrow(decidePreparedMutationIntent(intent, accepted))
    expect(decision._tag).toBe('Pending')
    if (decision._tag !== 'Pending') return expect.unreachable(decision._tag)
    expect(decision.order).toMatchObject({
      brokerOrderId: accepted.brokerOrderId,
      clientOrderId: intent.clientOrderId,
      intentId: intent.intentId,
      orderType: OrderType.Limit,
      limitPriceMicros: intent.limitPriceMicros,
      quantityAtoms: intent.quantityAtoms,
      status: OrderStatus.New,
      filledQuantityAtoms: '0',
    })

    const reconciledOrder: Order = {
      ...decision.order,
      observedAt: utcInstantFromEpochMillis(Date.parse(evaluatedAt) + 1_000),
    }
    expect(Result.getOrThrow(decidePendingMutationObservation(decision.order, [reconciledOrder]))).toEqual({
      _tag: 'StableOpen',
      order: reconciledOrder,
    })
    expect(
      Result.getOrThrow(
        decidePendingMutationObservation(decision.order, [
          { ...reconciledOrder, status: OrderStatus.Filled, filledQuantityAtoms: intent.quantityAtoms },
        ]),
      ),
    ).toMatchObject({ _tag: 'Recover', reason: 'terminal' })
    expect(Result.getOrThrow(decidePendingMutationObservation(decision.order, []))).toEqual({
      _tag: 'Recover',
      reason: 'missing',
    })
    expect(
      Result.isFailure(decidePendingMutationObservation(decision.order, [{ ...reconciledOrder, symbol: 'AMD' }])),
    ).toBe(true)
    expect(
      Result.isFailure(
        decidePendingMutationObservation(decision.order, [
          {
            ...reconciledOrder,
            notionalMicros: (BigInt(reconciledOrder.notionalMicros ?? '0') + 1n).toString(),
          },
        ]),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decidePendingMutationObservation(decision.order, [
          reconciledOrder,
          { ...reconciledOrder, brokerOrderId: 'conflicting-order' },
        ]),
      ),
    ).toBe(true)
  })

  test.each(['before-expiry', 'after-expiry'] as const)(
    'bounds an acknowledged DAY entry across its immutable expiry: %s',
    async (timing) => {
      const fixture = await executionLifecycleFixture()
      expect(fixture.intents).toHaveLength(1)
      const accepted: MutationEvent = acceptedSubmit(fixture.intent, 'stable-open-order', fixture.document.createdAt)
      const pending = Result.getOrThrow(decidePreparedMutationIntent(fixture.intent, accepted))
      if (pending._tag !== 'Pending') throw new Error('Expected an acknowledged order')
      const observedAt = utcInstantFromEpochMillis(
        Date.parse(timing === 'before-expiry' ? accepted.occurredAt : fixture.document.submissionCutoffAt) + 1000,
      )
      const step = await prepareStoredExecutionStep(
        fixture,
        storedIntent(fixture.intent, IntentState.Acknowledged, accepted.occurredAt),
        accepted,
        observedAt,
        { reconciledOrders: [{ ...pending.order, observedAt }] },
      )
      expect(step).toEqual(
        timing === 'before-expiry'
          ? { _tag: 'Wait', observedAt, waitReason: 'intent-nonterminal' }
          : { _tag: 'Execute', action: 'CANCEL', intentId: fixture.intent.intentId, observedAt },
      )
    },
  )

  test('drains a legacy open entry order when every-session execution rejects its multi-session strategy', async () => {
    const fixture = await executionLifecycleFixture()
    const accepted: MutationEvent = acceptedSubmit(fixture.intent, 'entry-order-to-cancel', fixture.document.createdAt)
    const pending = Result.getOrThrow(decidePreparedMutationIntent(fixture.intent, accepted))
    if (pending._tag !== 'Pending') return expect.unreachable('accepted entry intent must be pending')
    const observedAt = utcInstantFromEpochMillis(Date.parse(accepted.occurredAt) + accepted.consistencyDelayMs)
    const step = await prepareStoredExecutionStep(
      fixture,
      storedIntent(fixture.intent, IntentState.Acknowledged, accepted.occurredAt),
      accepted,
      observedAt,
      { allowSubmit: false, reconciledOrders: [{ ...pending.order, observedAt }], drainOpenOrders: true },
    )

    expect(step).toEqual({
      _tag: 'Execute',
      action: 'CANCEL',
      intentId: fixture.intent.intentId,
      observedAt,
    })
  })

  test('prefers the settled broker rejection to expired Jev entry evidence', async () => {
    const fixture = await executionLifecycleFixture()
    const observedAt = utcInstantFromEpochMillis(Date.parse(fixture.document.submissionCutoffAt) + 1000)
    const record = storedIntent(fixture.intent, IntentState.Terminal, observedAt, TerminalOutcome.Rejected)
    const step = await prepareStoredExecutionStep(fixture, record, undefined, observedAt)
    expect(step).toEqual({ _tag: 'Block', reason: CycleTerminalReason.Risk, observedAt })
  })

  test('executes unsubmitted intents and skips terminal intents in fresh mutation passes', () => {
    const base: Intent = {
      schemaVersion: 'bayn.execution-intent.v5',
      intentId: '9'.repeat(64),
      authorityGenerationHash: generationHash,
      strategyName: 'risk-balanced-trend',
      cycleId: 'a'.repeat(64),
      decisionHash: 'b'.repeat(64),
      policyHash: 'c'.repeat(64),
      accountId,
      clientOrderId: 'fresh-pass-intent',
      symbol: 'AMD',
      side: OrderSide.Buy,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: '1000000000',
      notionalLimitMicros: '100000000',
      limitPriceMicros: '100000000',
      state: IntentState.Planned,
      createdAt: evaluatedAt,
    }

    expect(Result.getOrThrow(decidePreparedMutationIntent(base, undefined))).toEqual({ _tag: 'Submit' })
    expect(
      Result.getOrThrow(
        decidePreparedMutationIntent(
          { ...base, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Filled },
          undefined,
        ),
      ),
    ).toEqual({ _tag: 'SkipTerminal' })
  })

  test('allows lookup recovery after authority restriction and cutoff while forbidding every fresh submit', () => {
    const recover = {
      _tag: 'Recover' as const,
      eventType: MutationEventType.SubmitUnknown,
    }
    expect(
      Result.isSuccess(
        decidePreparedMutationIntentAdmission(
          recover,
          Authority.Observe,
          cycle.window.submissionCutoffAt,
          cycle.window.submissionCutoffAt,
          1,
        ),
      ),
    ).toBe(true)

    const submit = { _tag: 'Submit' as const }
    expect(
      Result.isSuccess(
        decidePreparedCloseIntentAdmission(
          submit,
          evaluatedAt,
          cycle.window.submissionCutoffAt,
          0,
          ReconciliationStatus.Exact,
          true,
          0,
        ),
      ),
    ).toBe(true)
    expect(
      Option.getOrUndefined(
        Result.getFailure(
          decidePreparedCloseIntentAdmission(
            submit,
            evaluatedAt,
            cycle.window.submissionCutoffAt,
            0,
            ReconciliationStatus.Discrepancy,
          ),
        ),
      )?.reason,
    ).toBe('reconciliation-not-exact')
    expect(
      Option.getOrUndefined(
        Result.getFailure(
          decidePreparedMutationIntentAdmission(
            submit,
            Authority.Observe,
            evaluatedAt,
            cycle.window.submissionCutoffAt,
            0,
          ),
        ),
      )?.reason,
    ).toBe('authority')
    expect(
      Option.getOrUndefined(
        Result.getFailure(
          decidePreparedMutationIntentAdmission(
            submit,
            Authority.Execution,
            cycle.window.submissionCutoffAt,
            cycle.window.submissionCutoffAt,
            0,
          ),
        ),
      )?.reason,
    ).toBe('expiry')
    expect(
      Option.getOrUndefined(
        Result.getFailure(
          decidePreparedMutationIntentAdmission(
            submit,
            Authority.Execution,
            evaluatedAt,
            cycle.window.submissionCutoffAt,
            1,
          ),
        ),
      )?.reason,
    ).toBe('unknown-mutation')
    expect(
      Option.getOrUndefined(
        Result.getFailure(
          decidePreparedMutationIntentAdmission(
            submit,
            Authority.Execution,
            evaluatedAt,
            cycle.window.submissionCutoffAt,
            0,
            ReconciliationStatus.Discrepancy,
          ),
        ),
      )?.reason,
    ).toBe('reconciliation-not-exact')
    expect(
      Option.getOrUndefined(
        Result.getFailure(
          decidePreparedMutationIntentAdmission(
            submit,
            Authority.Execution,
            evaluatedAt,
            cycle.window.submissionCutoffAt,
            0,
            ReconciliationStatus.Exact,
            false,
          ),
        ),
      )?.reason,
    ).toBe('accounting-inexact')
    expect(
      Option.getOrUndefined(
        Result.getFailure(
          decidePreparedMutationIntentAdmission(
            submit,
            Authority.Execution,
            evaluatedAt,
            cycle.window.submissionCutoffAt,
            0,
            ReconciliationStatus.Exact,
            true,
            1,
          ),
        ),
      )?.reason,
    ).toBe('unknown-order')
  })

  test('chooses cancellation recovery before submit recovery and fresh-policy gates', async () => {
    const fixture = await executionLifecycleFixture()
    const event = (operation: MutationOperation, eventType: MutationEventType): MutationEvent => ({
      schemaVersion: 'bayn.paper-mutation-event.v1',
      eventId: Result.getOrThrow(canonicalHashV1Result({ operation, eventType, intentId: fixture.intent.intentId })),
      mutationId: Result.getOrThrow(canonicalHashV1Result({ operation, intentId: fixture.intent.intentId })),
      intentId: fixture.intent.intentId,
      sequence: 2,
      operation,
      eventType,
      requestHash: '1'.repeat(64),
      consistencyDelayMs: 1_000,
      occurredAt: fixture.document.createdAt,
    })

    const submit = event(MutationOperation.Submit, MutationEventType.SubmitAccepted)
    const cancel = event(MutationOperation.Cancel, MutationEventType.CancelUnknown)

    expect(Result.getOrThrow(decidePreparedMutationRecovery(fixture.intent, submit, cancel))).toEqual({
      _tag: 'Recover',
      operation: MutationOperation.Cancel,
      event: cancel,
    })
  })

  test('keeps OBSERVE recovery-only execution lookup-capable while fresh submit remains structurally unavailable', async () => {
    const fixture = await executionLifecycleFixture()
    const occurredAt = fixture.document.createdAt
    const observedAt = utcInstantFromEpochMillis(Date.parse(occurredAt) + 1_000)
    const submitUnknown: MutationEvent = {
      schemaVersion: 'bayn.paper-mutation-event.v1',
      eventId: '1'.repeat(64),
      mutationId: '2'.repeat(64),
      intentId: fixture.intent.intentId,
      sequence: 2,
      operation: MutationOperation.Submit,
      eventType: MutationEventType.SubmitUnknown,
      requestHash: Result.getOrThrow(canonicalHashV1Result(Result.getOrThrow(orderRequestBody(fixture.intent)))),
      consistencyDelayMs: 1_000,
      occurredAt,
    }
    const cancelUnknown: MutationEvent = {
      ...submitUnknown,
      eventId: '4'.repeat(64),
      mutationId: '5'.repeat(64),
      operation: MutationOperation.Cancel,
      eventType: MutationEventType.CancelUnknown,
      requestHash: '6'.repeat(64),
      brokerOrderId: 'recovery-only-order',
    }

    const backingOff = await prepareStoredExecutionStep(
      fixture,
      storedIntent(fixture.intent, IntentState.Unknown, occurredAt),
      submitUnknown,
      occurredAt,
      { unknownMutationCount: 1, latestCancel: cancelUnknown, allowSubmit: false },
    )
    expect(backingOff).toEqual({ _tag: 'Wait', observedAt: occurredAt, waitReason: 'MUTATION_RECOVERY_BACKOFF' })

    const recovery = await prepareStoredExecutionStep(
      fixture,
      storedIntent(fixture.intent, IntentState.Unknown, occurredAt),
      submitUnknown,
      observedAt,
      { unknownMutationCount: 1, latestCancel: cancelUnknown, allowSubmit: false },
    )
    expect(recovery).toEqual({
      _tag: 'Execute',
      action: 'RECOVER_CANCEL',
      intentId: fixture.intent.intentId,
      observedAt,
    })

    let commits = 0
    const intentStore: IntentStoreService = intentStoreFixture({
      ...noProtection,
      commit: () =>
        Effect.sync(() => {
          commits += 1
          throw new Error('OBSERVE recovery-only execution must not commit a fresh PAPER intent')
        }),
      read: () => Effect.succeed(Option.none()),
    })
    const mutationStore = mutationStoreFixture({
      latest: () => Effect.as(Effect.void, undefined),
    })
    const waiting = await Effect.runPromise(
      atTestTime(Date.parse(observedAt), () =>
        prepareNextMutationIntent({
          input: fixture.input,
          preparation: fixture.preparation,
          policy: fixture.policy,
          cycle: fixture.boundCycle,
          document: fixture.document,
          reconcile: Effect.die(
            new Error('OBSERVE recovery-only execution must not reconcile before refusing fresh submit'),
          ),
          allowSubmit: false,
        }),
      ).pipe(
        Effect.provideService(BrokerRead, decisionBrokerRead(calendarRead([]))),
        Effect.provideService(IntentStore, intentStore),
        Effect.provideService(MutationStore, mutationStore),
        withExecutionStores(unusedExecutionStores),
        Effect.provideService(WriterFence, {} as WriterFenceService),
        withEmptyCandidateObservations,
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(waiting).toEqual({ _tag: 'Wait', observedAt, waitReason: 'SUBMISSION_NOT_ALLOWED' })
    expect(commits).toBe(0)
  })

  test('completes PAPER only after every intent is filled and a later exact reconciliation closes unknowns', () => {
    const intentUpdatedAt = '2026-09-04T16:45:03.000Z'
    const laterReconciliation = {
      status: ReconciliationStatus.Exact,
      reconciledAt: '2026-09-04T16:45:04.000Z',
      accountingExact: true,
      unknownMutationCount: 0,
      unknownOrderCount: 0,
      openPositionCount: 0,
    } as const
    const filled = {
      state: IntentState.Terminal,
      terminalOutcome: TerminalOutcome.Filled,
      updatedAt: intentUpdatedAt,
      latestMutationAt: intentUpdatedAt,
    } as const

    expect(
      decideExecutionPhaseCompletion(
        'CLOSE',
        evaluatedAt,
        [
          {
            state: IntentState.Acknowledged,
            updatedAt: filled.updatedAt,
            latestMutationAt: filled.latestMutationAt,
          },
        ],
        laterReconciliation,
      ),
    ).toEqual({ _tag: 'Wait', reason: 'intent-nonterminal' })
    expect(
      decideExecutionPhaseCompletion(
        'CLOSE',
        evaluatedAt,
        [{ ...filled, terminalOutcome: TerminalOutcome.Rejected }],
        laterReconciliation,
      ),
    ).toEqual({ _tag: 'Wait', reason: 'intent-unsuccessful' })
    expect(
      decideExecutionPhaseCompletion('CLOSE', evaluatedAt, [filled], {
        ...laterReconciliation,
        reconciledAt: intentUpdatedAt,
      }),
    ).toEqual({ _tag: 'Wait', reason: 'reconciliation-not-later' })
    expect(
      decideExecutionPhaseCompletion('CLOSE', evaluatedAt, [filled], {
        ...laterReconciliation,
        unknownMutationCount: 1,
      }),
    ).toEqual({ _tag: 'Wait', reason: 'unknown-mutation' })
    expect(decideExecutionPhaseCompletion('CLOSE', evaluatedAt, [filled], laterReconciliation)).toEqual({
      _tag: 'Complete',
    })
    const held = { ...laterReconciliation, openPositionCount: 1 }
    expect(decideExecutionPhaseCompletion('ENTRY', evaluatedAt, [filled], held)).toEqual({ _tag: 'Complete' })
    expect(decideExecutionPhaseCompletion('CLOSE', evaluatedAt, [filled], held)).toEqual({
      _tag: 'Wait',
      reason: 'open-position',
    })
    for (const blocked of [
      { ...held, reconciledAt: intentUpdatedAt },
      { ...held, accountingExact: false },
      { ...held, unknownMutationCount: 1 },
      { ...held, unknownOrderCount: 1 },
    ])
      expect(decideExecutionPhaseCompletion('ENTRY', evaluatedAt, [filled], blocked)._tag).toBe('Wait')
    const partial = {
      ...filled,
      terminalOutcome: TerminalOutcome.Canceled,
      terminalDisposition: 'PARTIAL_FILL_LIMIT' as const,
    }
    expect(decideExecutionPhaseCompletion('ENTRY', evaluatedAt, [partial], held)).toEqual({ _tag: 'Complete' })
    expect(decideExecutionPhaseCompletion('CLOSE', evaluatedAt, [partial], held)).toEqual({
      _tag: 'Wait',
      reason: 'intent-unsuccessful',
    })
    expect(countOpenPositions([{ quantityAtoms: '0' }, { quantityAtoms: '-1000' }, { quantityAtoms: '2000' }])).toBe(2)
  })

  test('completes an entry after an exact zero-fill LIMIT/IOC cancellation without containing authority', () => {
    const intent = {
      accountId,
      clientOrderId: `b1_${'Z'.repeat(43)}`,
      intentId: '9'.repeat(64),
      orderType: OrderType.Limit,
      quantityAtoms: '3000000000',
      side: OrderSide.Buy,
      state: IntentState.Terminal,
      symbol: 'AMD',
      terminalOutcome: TerminalOutcome.Canceled,
      timeInForce: TimeInForce.Day,
    } as const
    const order = {
      accountId,
      brokerOrderId: 'zero-fill-ioc-order',
      clientOrderId: intent.clientOrderId,
      filledQuantityAtoms: '0',
      intentId: intent.intentId,
      orderType: intent.orderType,
      quantityAtoms: intent.quantityAtoms,
      side: intent.side,
      status: OrderStatus.Canceled,
      symbol: intent.symbol,
      timeInForce: intent.timeInForce,
    } as const
    const dispositionInput = {
      intent,
      acceptedBrokerOrderId: order.brokerOrderId,
      orders: [order],
    } as const

    expect(decideExecutionIntentTerminalDisposition({ ...dispositionInput, phase: 'ENTRY' })).toBe(
      'BENIGN_ZERO_FILL_LIMIT',
    )
    expect(
      decideExecutionIntentTerminalDisposition({
        ...dispositionInput,
        phase: 'ENTRY',
        orders: [{ ...order, filledQuantityAtoms: '1000' }],
      }),
    ).toBe('PARTIAL_FILL_LIMIT')
    expect(decideExecutionIntentTerminalDisposition({ ...dispositionInput, phase: 'CLOSE' })).toBe('UNSUCCESSFUL')
    for (const filledQuantityAtoms of ['-1', intent.quantityAtoms, '4000000000']) {
      expect(
        decideExecutionIntentTerminalDisposition({
          ...dispositionInput,
          phase: 'ENTRY',
          orders: [{ ...order, filledQuantityAtoms }],
        }),
      ).toBe('UNSUCCESSFUL')
    }
    for (const divergent of [
      { ...order, filledQuantityAtoms: '1000000000', brokerOrderId: 'other-order' },
      { ...order, filledQuantityAtoms: '1000000000', intentId: '8'.repeat(64) },
      { ...order, filledQuantityAtoms: '1000000000', accountId: 'other-account' },
      { ...order, filledQuantityAtoms: '1000000000', status: OrderStatus.PartiallyFilled },
    ]) {
      expect(
        decideExecutionIntentTerminalDisposition({ ...dispositionInput, phase: 'ENTRY', orders: [divergent] }),
      ).toBe('UNSUCCESSFUL')
    }
    expect(
      decideExecutionIntentTerminalDisposition({ ...dispositionInput, phase: 'ENTRY', orders: [order, order] }),
    ).toBe('UNSUCCESSFUL')
    expect(decideExecutionIntentTerminalDisposition({ intent, phase: 'ENTRY', orders: [order] })).toBe('UNSUCCESSFUL')

    expect(
      decideExecutionPhaseCompletion(
        'ENTRY',
        evaluatedAt,
        [
          {
            state: IntentState.Terminal,
            terminalOutcome: TerminalOutcome.Canceled,
            terminalDisposition: 'BENIGN_ZERO_FILL_LIMIT',
            updatedAt: '2026-09-04T16:45:03.000Z',
            latestMutationAt: '2026-09-04T16:45:03.000Z',
          },
        ],
        {
          status: ReconciliationStatus.Exact,
          reconciledAt: '2026-09-04T16:45:04.000Z',
          accountingExact: true,
          unknownMutationCount: 0,
          unknownOrderCount: 0,
          openPositionCount: 0,
        },
      ),
    ).toEqual({ _tag: 'Complete' })
  })

  test('completes an already-flat cycle without constructing a close plan', () => {
    const flat = {
      report: {
        reconciliation: { status: ReconciliationStatus.Exact },
        metrics: { accountingExact: true },
      },
      brokerState: {
        positions: [],
        orders: [{ status: OrderStatus.Canceled }],
        unknownOrderCount: 0,
      },
      riskContext: { unknownMutationCount: 0 },
    } as const

    expect(isExecutionCycleReconciledFlat(flat)).toBe(true)
    expect(
      isExecutionCycleReconciledFlat({
        ...flat,
        brokerState: { ...flat.brokerState, orders: [{ status: OrderStatus.Pending }] },
      }),
    ).toBe(false)
    expect(
      isExecutionCycleReconciledFlat({
        ...flat,
        brokerState: { ...flat.brokerState, positions: [{ quantityAtoms: '1000' }] },
      }),
    ).toBe(false)
    expect(isExecutionCycleReconciledFlat({ ...flat, riskContext: { unknownMutationCount: 1 } })).toBe(false)
  })

  test('uses the persisted reconciliation time when completing an already-flat cycle', () => {
    const reconciliationCompletedAt = '2026-09-04T16:45:04.000Z'
    const flatReconciliation = reconciliationResultAt(reconciliationCompletedAt)

    expect(decideReconciledExecutionCycleCompletion(flatReconciliation)).toEqual({
      _tag: 'Complete',
      observedAt: reconciliationCompletedAt,
    })
    expect(decideReconciledExecutionCycleTerminalization(flatReconciliation, 'COMPLETE')).toEqual({
      _tag: 'Complete',
      observedAt: reconciliationCompletedAt,
    })
    expect(decideReconciledExecutionCycleTerminalization(flatReconciliation, 'BENIGN_ZERO_FILL')).toEqual({
      _tag: 'Complete',
      observedAt: reconciliationCompletedAt,
    })
    expect(decideReconciledExecutionCycleTerminalization(flatReconciliation, 'MISSING')).toEqual({
      _tag: 'Block',
      reason: CycleTerminalReason.MissedSubmission,
      observedAt: reconciliationCompletedAt,
    })
    expect(decideReconciledExecutionCycleTerminalization(flatReconciliation, 'UNSUCCESSFUL')).toEqual({
      _tag: 'Block',
      reason: CycleTerminalReason.Risk,
      observedAt: reconciliationCompletedAt,
    })
  })

  test.each([
    [MutationEventType.SubmitRejected, { _tag: 'Settled', outcome: 'rejected' }],
    [MutationEventType.SubmitDenied, { _tag: 'Settled', outcome: 'denied' }],
    [MutationEventType.SubmitUnknown, { _tag: 'Unresolved', eventType: MutationEventType.SubmitUnknown }],
    [MutationEventType.CancelAccepted, { _tag: 'Settled', outcome: 'accepted' }],
    [MutationEventType.CancelUnknown, { _tag: 'Unresolved', eventType: MutationEventType.CancelUnknown }],
  ] as const)('classifies %s for durable mutation settlement', (event, settlement) => {
    expect(decideMutationIntentSettlement(event)).toEqual(settlement)
  })

  test.each([
    ['accepted', true, 1_250],
    ['rejected', true, 0],
    ['accepted', false, 0],
  ] as const)('reconciles %s submit (advanced=%s) after %sms', (outcome, mutationAdvanced, delayMs) => {
    expect(
      mutationIntentReconciliationDelayMs({
        settlement: { _tag: 'Settled', outcome },
        consistencyDelayMs: 1_250,
        operation: MutationOperation.Submit,
        mutationAdvanced,
      }),
    ).toBe(delayMs)
  })

  test('replays a terminal rejection without resubmission and executes the later-cycle intent', async () => {
    const rejectedIntentId = 'a'.repeat(64)
    const laterIntentId = 'b'.repeat(64)
    const event = (intentId: string, eventType: MutationEventType) => ({
      schemaVersion: 'bayn.paper-mutation-event.v1' as const,
      eventId: Result.getOrThrow(canonicalHashV1Result({ intentId, eventType })),
      mutationId: Result.getOrThrow(canonicalHashV1Result({ intentId, operation: 'SUBMIT' })),
      intentId,
      sequence: 2,
      operation: MutationOperation.Submit,
      eventType,
      requestHash: '1'.repeat(64),
      consistencyDelayMs: 1_000,
      occurredAt: evaluatedAt,
    })
    const rejected = event(rejectedIntentId, MutationEventType.SubmitRejected)
    const accepted = event(laterIntentId, MutationEventType.SubmitAccepted)
    const submitted: string[] = []
    const submitDeadlines: string[] = []
    let recoveries = 0
    const program: ExecutionProgram = {
      ...sandboxExecutionProgram(),
      submit: (intentId, _consistencyDelayMs, submitExpiresAt) =>
        Effect.sync(() => {
          submitted.push(intentId)
          submitDeadlines.push(submitExpiresAt)
          return accepted
        }),
      recover: () =>
        Effect.sync(() => {
          recoveries += 1
          return accepted
        }),
    }
    const store = mutationStoreFixture({
      latest: (intentId: string) => Effect.succeed(intentId === rejectedIntentId ? rejected : undefined),
    })

    await Effect.runPromise(
      Effect.forEach(
        [rejectedIntentId, laterIntentId],
        (intentId) => executeMutationIntent(program, intentId, 'SUBMIT', '9999-12-31T23:59:59.999Z'),
        {
          concurrency: 1,
          discard: true,
        },
      ).pipe(Effect.provideService(MutationStore, store)),
    )

    expect(submitted).toEqual([laterIntentId])
    expect(submitDeadlines).toEqual(['9999-12-31T23:59:59.999Z'])
    expect(recoveries).toBe(0)
  })

  test('dispatches one fresh cancellation while recovery actions remain lookup-only', async () => {
    const intentId = 'd'.repeat(64)
    const accepted: MutationEvent = {
      schemaVersion: 'bayn.paper-mutation-event.v1',
      eventId: 'e'.repeat(64),
      mutationId: 'f'.repeat(64),
      intentId,
      sequence: 2,
      operation: MutationOperation.Submit,
      eventType: MutationEventType.SubmitAccepted,
      requestHash: '1'.repeat(64),
      consistencyDelayMs: 1_000,
      brokerOrderId: 'accepted-broker-order',
      occurredAt: evaluatedAt,
    }
    const { brokerOrderId: _acceptedBrokerOrderId, ...acceptedWithoutBrokerOrderId } = accepted
    const unknownEvent: MutationEvent = {
      ...acceptedWithoutBrokerOrderId,
      eventId: '2'.repeat(64),
      eventType: MutationEventType.SubmitUnknown,
    }
    const cancelAccepted: MutationEvent = {
      ...accepted,
      eventId: '3'.repeat(64),
      mutationId: '4'.repeat(64),
      operation: MutationOperation.Cancel,
      eventType: MutationEventType.CancelAccepted,
      requestHash: '5'.repeat(64),
    }
    const cancelUnknown: MutationEvent = {
      ...cancelAccepted,
      eventId: '6'.repeat(64),
      eventType: MutationEventType.CancelUnknown,
    }
    const dueAt = utcInstantFromEpochMillis(Date.parse(evaluatedAt) + accepted.consistencyDelayMs)
    expect(mutationRecoveryIsDue(accepted, utcInstantFromEpochMillis(Date.parse(dueAt) - 1))).toBe(false)
    expect(mutationRecoveryIsDue(accepted, dueAt)).toBe(true)
    expect(executionSubmitExpiresAt(cycle.window.submissionCutoffAt, evaluatedAt)).toBe(evaluatedAt)
    expect(executionSubmitExpiresAt(evaluatedAt, cycle.window.submissionCutoffAt)).toBe(evaluatedAt)

    let submits = 0
    let cancels = 0
    const recoveries: MutationOperation[] = []
    const program: ExecutionProgram = {
      ...sandboxExecutionProgram(),
      submit: () =>
        Effect.sync(() => {
          submits += 1
          return accepted
        }),
      cancel: () =>
        Effect.sync(() => {
          cancels += 1
          return cancelAccepted
        }),
      recover: (_intentId, operation) =>
        Effect.sync(() => {
          recoveries.push(operation)
          return {
            ...(operation === MutationOperation.Submit ? accepted : cancelAccepted),
            eventId: Result.getOrThrow(
              canonicalHashV1Result({ intentId, operation, eventType: MutationEventType.RecoveryFound }),
            ),
            eventType: MutationEventType.RecoveryFound,
          }
        }),
    }
    let latestSubmit: MutationEvent | undefined = accepted
    let latestCancel: MutationEvent | undefined
    const store = mutationStoreFixture({
      latest: (_intentId: string, operation: MutationOperation) =>
        Effect.succeed(operation === MutationOperation.Submit ? latestSubmit : latestCancel),
    })

    await Effect.runPromise(
      executeMutationIntent(program, intentId, 'RECOVER_SUBMIT').pipe(Effect.provideService(MutationStore, store)),
    )
    latestSubmit = unknownEvent
    await Effect.runPromise(
      executeMutationIntent(program, intentId, 'RECOVER_SUBMIT').pipe(Effect.provideService(MutationStore, store)),
    )
    latestSubmit = accepted
    await Effect.runPromise(
      executeMutationIntent(program, intentId, 'CANCEL').pipe(Effect.provideService(MutationStore, store)),
    )
    latestCancel = cancelAccepted
    await Effect.runPromise(
      executeMutationIntent(program, intentId, 'RECOVER_CANCEL').pipe(Effect.provideService(MutationStore, store)),
    )
    latestCancel = cancelUnknown
    await Effect.runPromise(
      executeMutationIntent(program, intentId, 'RECOVER_CANCEL').pipe(Effect.provideService(MutationStore, store)),
    )

    expect(submits).toBe(0)
    expect(cancels).toBe(1)
    expect(recoveries).toEqual([
      MutationOperation.Submit,
      MutationOperation.Submit,
      MutationOperation.Cancel,
      MutationOperation.Cancel,
    ])

    const missingStore = mutationStoreFixture({
      latest: () => Effect.as(Effect.void, undefined),
    })
    const failure = await Effect.runPromise(
      Effect.flip(
        executeMutationIntent(program, intentId, 'RECOVER_SUBMIT').pipe(
          Effect.provideService(MutationStore, missingStore),
        ),
      ),
    )
    expect(failure).toMatchObject({
      failure: 'contract',
      message: 'lookup-only execution recovery lost its durable submit evidence',
    })
    const cancelFailure = await Effect.runPromise(
      Effect.flip(
        executeMutationIntent(program, intentId, 'RECOVER_CANCEL').pipe(
          Effect.provideService(MutationStore, missingStore),
        ),
      ),
    )
    expect(cancelFailure).toMatchObject({
      failure: 'contract',
      message: 'lookup-only execution recovery lost its durable cancel evidence',
    })
    expect(submits).toBe(0)
    expect(cancels).toBe(1)
  })

  test('classifies an identical stable recovery observation as read-only', async () => {
    const intentId = '7'.repeat(64)
    const accepted: MutationEvent = {
      schemaVersion: 'bayn.paper-mutation-event.v1',
      eventId: '8'.repeat(64),
      mutationId: '9'.repeat(64),
      intentId,
      sequence: 2,
      operation: MutationOperation.Submit,
      eventType: MutationEventType.RecoveryFound,
      requestHash: 'a'.repeat(64),
      consistencyDelayMs: 1_000,
      brokerOrderId: 'stable-open-order',
      occurredAt: evaluatedAt,
    }
    const result = await Effect.runPromise(
      executeMutationIntent(
        {
          ...sandboxExecutionProgram(),
          recover: () => Effect.succeed(accepted),
        },
        intentId,
        'RECOVER_SUBMIT',
      ).pipe(
        withFixtureMutationStore({
          latest: () => Effect.succeed(accepted),
        }),
      ),
    )

    expect(result).toEqual({
      settlement: { _tag: 'Settled', outcome: 'accepted' },
      consistencyDelayMs: 1_000,
      operation: MutationOperation.Submit,
      mutationAdvanced: false,
    })
    expect(mutationIntentReconciliationDelayMs(result)).toBe(0)
  })

  test.each([
    ['accepted', IntentState.Acknowledged, 0],
    ['unknown', IntentState.Unknown, 1],
  ] as const)(
    'keeps a %s submit lookup-recoverable after its immutable cutoff',
    async (kind, state, unknownMutationCount) => {
      const fixture = await executionLifecycleFixture()
      const occurredAt = fixture.document.createdAt
      const afterCutoff = utcInstantFromEpochMillis(Date.parse(fixture.document.submissionCutoffAt) + 1_000)
      const record = storedIntent(fixture.intent, state, occurredAt)
      const event: MutationEvent =
        kind === 'accepted'
          ? acceptedSubmit(fixture.intent, 'accepted-past-cutoff', occurredAt)
          : {
              schemaVersion: 'bayn.paper-mutation-event.v1',
              eventId: '4'.repeat(64),
              mutationId: '5'.repeat(64),
              intentId: fixture.intent.intentId,
              sequence: 2,
              operation: MutationOperation.Submit,
              eventType: MutationEventType.SubmitUnknown,
              requestHash: '6'.repeat(64),
              consistencyDelayMs: 1_000,
              occurredAt,
            }
      const step = await prepareStoredExecutionStep(fixture, record, event, afterCutoff, { unknownMutationCount })
      expect(step).toEqual({
        _tag: 'Execute',
        action: 'RECOVER_SUBMIT',
        intentId: fixture.intent.intentId,
        observedAt: afterCutoff,
      })
    },
  )

  test.each([
    {
      name: 'marks RECOVER_SUBMIT reconciledTerminalObservation when SUBMIT_ACCEPTED order is already terminal in EXACT reconciliation',
      eventKind: 'accepted' as const,
      orderStatus: OrderStatus.Filled,
      includeReconciledOrder: true,
      unknownMutationCount: 0,
      expectedReconciledTerminal: true,
    },
    {
      name: 'does not mark RECOVER_SUBMIT reconciledTerminalObservation for SUBMIT_UNKNOWN',
      eventKind: 'unknown' as const,
      orderStatus: OrderStatus.Filled,
      includeReconciledOrder: true,
      unknownMutationCount: 1,
      expectedReconciledTerminal: false,
    },
    {
      name: 'does not mark RECOVER_SUBMIT reconciledTerminalObservation when order is missing from reconciliation',
      eventKind: 'accepted' as const,
      orderStatus: OrderStatus.Filled,
      includeReconciledOrder: false,
      unknownMutationCount: 0,
      expectedReconciledTerminal: false,
    },
    {
      name: 'does not mark RECOVER_SUBMIT reconciledTerminalObservation when reconciled order is non-terminal',
      eventKind: 'accepted' as const,
      orderStatus: OrderStatus.New,
      includeReconciledOrder: true,
      unknownMutationCount: 0,
      expectedReconciledTerminal: false,
    },
    {
      name: 'does not mark RECOVER_SUBMIT reconciledTerminalObservation when unknownMutationCount is non-zero',
      eventKind: 'accepted' as const,
      orderStatus: OrderStatus.Filled,
      includeReconciledOrder: true,
      unknownMutationCount: 1,
      expectedReconciledTerminal: false,
    },
  ])(
    '$name',
    async ({ eventKind, orderStatus, includeReconciledOrder, unknownMutationCount, expectedReconciledTerminal }) => {
      const fixture = await executionLifecycleFixture()
      const occurredAt = fixture.document.createdAt
      const observedAt = utcInstantFromEpochMillis(Date.parse(occurredAt) + 1_000)
      const accepted = acceptedSubmit(fixture.intent, 'reconciled-terminal-order', occurredAt)
      const pending = Result.getOrThrow(decidePreparedMutationIntent(fixture.intent, accepted))
      if (pending._tag !== 'Pending') throw new Error('Expected an acknowledged order')
      const event: MutationEvent =
        eventKind === 'accepted'
          ? accepted
          : {
              schemaVersion: 'bayn.paper-mutation-event.v1',
              eventId: '4'.repeat(64),
              mutationId: '5'.repeat(64),
              intentId: fixture.intent.intentId,
              sequence: 2,
              operation: MutationOperation.Submit,
              eventType: MutationEventType.SubmitUnknown,
              requestHash: '6'.repeat(64),
              consistencyDelayMs: 1_000,
              occurredAt,
            }
      const record = storedIntent(
        fixture.intent,
        eventKind === 'accepted' ? IntentState.Acknowledged : IntentState.Unknown,
        occurredAt,
      )
      const reconciledOrders: readonly Order[] = includeReconciledOrder
        ? [
            {
              ...pending.order,
              status: orderStatus,
              filledQuantityAtoms: orderStatus === OrderStatus.Filled ? (pending.order.quantityAtoms ?? '0') : '0',
              observedAt,
            },
          ]
        : []
      const step = await prepareStoredExecutionStep(fixture, record, event, observedAt, {
        unknownMutationCount,
        reconciledOrders,
      })
      if (orderStatus === OrderStatus.New) {
        expect(step).toEqual({ _tag: 'Wait', observedAt, waitReason: 'intent-nonterminal' })
        return
      }
      expect(step).toMatchObject({
        _tag: 'Execute',
        action: 'RECOVER_SUBMIT',
        intentId: fixture.intent.intentId,
        observedAt,
      })
      if (step._tag !== 'Execute' || step.action !== 'RECOVER_SUBMIT') throw new Error('Expected RECOVER_SUBMIT')
      expect(step.reconciledTerminalObservation === true).toBe(expectedReconciledTerminal)

      const outcome = await Effect.runPromise(
        executePreparedMutationCycleStep(
          fixture.boundCycle,
          step,
          {
            _tag: 'Mutation',
            executionProgram: {
              ...sandboxExecutionProgram(),
              recover: () =>
                Effect.succeed({
                  ...accepted,
                  eventId: 'f'.repeat(64),
                  sequence: 3,
                  eventType: MutationEventType.RecoveryFound,
                  occurredAt: observedAt,
                }),
            },
          },
          false,
          undefined,
          undefined,
        ).pipe(
          withFixtureMutationStore({
            latest: (_id, op) => Effect.succeed(op === MutationOperation.Submit ? event : undefined),
          }),
          Effect.provideService(IntentStore, intentStoreFixture(noProtection)),
          Effect.provideService(CycleStore, cycleStoreFixture({})),
          Effect.provideService(
            BrokerRead,
            decisionBrokerRead(() => Effect.die(new Error('unused broker read'))),
          ),
          withExecutionStores(unusedExecutionStores),
          Effect.provideService(WriterFence, { check: Effect.void, transaction: (effect) => effect }),
          withEmptyCandidateObservations,
          provideJevTestServices,
        ),
      )
      expect(outcome).toMatchObject({
        _tag: 'PostMutationReconciliation',
        delayMs: expectedReconciledTerminal ? 1 : 1_000,
      })
      if (outcome._tag === 'PostMutationReconciliation') {
        expect(outcome.brokerRefreshRequired).toBe(expectedReconciledTerminal ? false : undefined)
      }
    },
  )

  test('falls back to POST_MUTATION_RECONCILIATION when healthSnapshot fails during RECOVER_SUBMIT', async () => {
    const fixture = await executionLifecycleFixture()
    const occurredAt = fixture.document.createdAt
    const observedAt = utcInstantFromEpochMillis(Date.parse(occurredAt) + 1_000)
    const accepted = acceptedSubmit(fixture.intent, 'invalidated-during-recovery', occurredAt)
    const baseBroker = decisionBrokerRead(() => Effect.die(new Error('unused broker read')))
    const invalidatedBroker = {
      ...baseBroker,
      projection: {
        healthSnapshot: Effect.fail(observationUnavailable('observation invalidated during recovery')),
        reconciliationSnapshot: Effect.die(new Error('unused reconciliationSnapshot')),
        submissionSnapshot: () => Effect.die(new Error('unused submissionSnapshot')),
        fresh: baseBroker,
        invalidate: Effect.void,
        withMutation: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
      },
    }
    const outcome = await Effect.runPromise(
      executePreparedMutationCycleStep(
        fixture.boundCycle,
        {
          _tag: 'Execute',
          action: 'RECOVER_SUBMIT',
          intentId: fixture.intent.intentId,
          observedAt,
          reconciledTerminalObservation: true,
        },
        {
          _tag: 'Mutation',
          executionProgram: {
            ...sandboxExecutionProgram(),
            recover: () =>
              Effect.succeed({
                ...accepted,
                eventId: 'f'.repeat(64),
                sequence: 3,
                eventType: MutationEventType.RecoveryFound,
                occurredAt: observedAt,
              }),
          },
        },
        false,
        undefined,
        undefined,
      ).pipe(
        withFixtureMutationStore({
          latest: (_id, op) => Effect.succeed(op === MutationOperation.Submit ? accepted : undefined),
        }),
        Effect.provideService(IntentStore, intentStoreFixture(noProtection)),
        Effect.provideService(CycleStore, cycleStoreFixture({})),
        Effect.provideService(BrokerRead, invalidatedBroker),
        withExecutionStores(unusedExecutionStores),
        Effect.provideService(WriterFence, { check: Effect.void, transaction: (effect) => effect }),
        withEmptyCandidateObservations,
        provideJevTestServices,
      ),
    )
    expect(outcome).toMatchObject({
      _tag: 'PostMutationReconciliation',
      delayMs: 1_000,
    })
    if (outcome._tag === 'PostMutationReconciliation') {
      expect(outcome.brokerRefreshRequired).toBeUndefined()
    }
  })

  test('never creates a fresh submit POST once the immutable cutoff is reached', async () => {
    const fixture = await executionLifecycleFixture()
    let submits = 0
    const program: ExecutionProgram = {
      ...sandboxExecutionProgram(),
      submit: () =>
        Effect.sync(() => {
          submits += 1
          throw new Error('fresh submit must not reach broker I/O after cutoff')
        }),
    }
    const store = mutationStoreFixture({
      latest: () => Effect.as(Effect.void, undefined),
    })
    const failure = await Effect.runPromise(
      Effect.flip(
        atTestTime(Date.parse(fixture.document.submissionCutoffAt), () =>
          executeMutationIntent(program, fixture.intent.intentId, 'SUBMIT', fixture.document.submissionCutoffAt),
        ).pipe(Effect.provideService(MutationStore, store), Effect.provide(TestClock.layer())),
      ),
    )

    expect(failure).toMatchObject({
      failure: 'contract',
      message: 'fresh broker submit crossed its immutable submission cutoff before broker I/O',
    })
    expect(submits).toBe(0)
  })

  test('does not restrict PAPER authority when the causal cycle block is rejected', async () => {
    const fixture = await executionLifecycleFixture()
    const observedAt = fixture.document.submissionCutoffAt
    const unused = Effect.die(new Error('failed PAPER terminalization used an unrelated store operation'))
    let restrictions = 0
    const cycleStore: CycleStoreShape = cycleStoreFixture({
      block: () =>
        Effect.fail(
          new CycleStoreError({
            operation: 'block',
            failure: 'query',
            persistenceFailure: 'constraint',
            message: 'open mutation prevents cycle block',
          }),
        ),
    })
    const authorityRestrictionStore: AuthorityRestrictionStoreShape = {
      restrictAuthority: () =>
        Effect.sync(() => {
          restrictions += 1
        }),
    }
    const writerFence: WriterFenceService = {
      check: unused,
      transaction: (effect) => effect,
    }
    const blockedCycleIntentStore: BlockedCycleIntentStoreShape = {
      settleCurrentTerminalGeneration: () => Effect.die(new Error('startup recovery is outside this unit boundary')),
      terminalizeUntouchedApproved: () => Effect.die(new Error('rejected cycle block must not terminalize intents')),
    }

    const failure = await Effect.runPromise(
      Effect.flip(
        terminalizeBlockedExecutionCycle(
          fixture.boundCycle,
          {
            _tag: 'Block',
            reason: CycleTerminalReason.MissedSubmission,
            observedAt,
          },
          generationHash,
          blockedCycleIntentStore,
        ).pipe(
          Effect.provideService(CycleStore, cycleStore),
          Effect.provideService(AuthorityRestrictionStore, authorityRestrictionStore),
          Effect.provideService(WriterFence, writerFence),
          withEmptyCandidateObservations,
          provideJevTestServices,
        ),
      ),
    )

    expect(failure).toMatchObject({
      failure: 'store',
      message: 'blocked execution cycle finalization failed',
    })
    expect(restrictions).toBe(0)
  })

  test.each([
    { label: 'risk expiry minus 1ms', boundary: 'risk', offsetMs: -1, reason: undefined },
    { label: 'risk expiry equality', boundary: 'risk', offsetMs: 0, reason: CycleTerminalReason.Risk },
    { label: 'risk expiry plus 1ms', boundary: 'risk', offsetMs: 1, reason: CycleTerminalReason.Risk },
    { label: 'cutoff minus 1ms', boundary: 'cutoff', offsetMs: -1, reason: CycleTerminalReason.Risk },
    { label: 'cutoff equality', boundary: 'cutoff', offsetMs: 0, reason: CycleTerminalReason.MissedSubmission },
    { label: 'cutoff plus 1ms', boundary: 'cutoff', offsetMs: 1, reason: CycleTerminalReason.MissedSubmission },
  ] as const)(
    'selects expiry recovery for a restricted approved intent at $label',
    async ({ boundary, offsetMs, reason }) => {
      const fixture = await executionLifecycleFixture()
      const riskExpiresAt = fixture.risk.evaluation.decision.expiresAt
      expect(Date.parse(riskExpiresAt) + 1).toBeLessThan(Date.parse(fixture.document.submissionCutoffAt))
      const observedAt = utcInstantFromEpochMillis(
        Date.parse(boundary === 'risk' ? riskExpiresAt : fixture.document.submissionCutoffAt) + offsetMs,
      )
      const record = storedIntent(fixture.intent, IntentState.Approved, fixture.document.createdAt)
      const restrictions: string[] = []
      const step = await prepareStoredExecutionStep(fixture, record, undefined, observedAt, {
        onRestriction: (restriction) => restrictions.push(restriction),
        allowSubmit: false,
        effectiveAuthority: Authority.Observe,
      })

      expect(step).toEqual(
        reason === undefined
          ? { _tag: 'Wait', observedAt, waitReason: 'SUBMISSION_NOT_ALLOWED' }
          : { _tag: 'Block', reason, observedAt },
      )
      expect(restrictions).toEqual([])
    },
  )

  test.each([
    { eventType: MutationEventType.SubmitStarted, operation: MutationOperation.Submit, state: IntentState.IoStarted },
    { eventType: MutationEventType.SubmitUnknown, operation: MutationOperation.Submit, state: IntentState.Unknown },
    {
      eventType: MutationEventType.SubmitAccepted,
      operation: MutationOperation.Submit,
      state: IntentState.Acknowledged,
    },
    { eventType: MutationEventType.RecoveryFound, operation: MutationOperation.Submit, state: IntentState.Recovered },
    {
      eventType: MutationEventType.CancelStarted,
      operation: MutationOperation.Cancel,
      state: IntentState.Acknowledged,
    },
    {
      eventType: MutationEventType.CancelAccepted,
      operation: MutationOperation.Cancel,
      state: IntentState.Acknowledged,
    },
    { eventType: MutationEventType.CancelUnknown, operation: MutationOperation.Cancel, state: IntentState.Unknown },
  ])('preserves $eventType recovery ahead of restricted intent expiry', async ({ eventType, operation, state }) => {
    const fixture = await executionLifecycleFixture()
    const observedAt = fixture.risk.evaluation.decision.expiresAt
    const occurredAt = utcInstantFromEpochMillis(Date.parse(observedAt) - 1_000)
    const accepted: MutationEvent = acceptedSubmit(fixture.intent, 'restricted-expiry-recovery-order', occurredAt)
    const event: MutationEvent = {
      ...accepted,
      eventId: '3'.repeat(64),
      mutationId: '4'.repeat(64),
      operation,
      eventType,
    }
    const latestSubmit = operation === MutationOperation.Submit ? event : accepted
    const latestCancel = operation === MutationOperation.Cancel ? event : undefined
    const record = storedIntent(fixture.intent, state, occurredAt)
    const restrictions: string[] = []
    const step = await prepareStoredExecutionStep(fixture, record, latestSubmit, observedAt, {
      unknownMutationCount: 1,
      onRestriction: (restriction) => restrictions.push(restriction),
      latestCancel,
      allowSubmit: false,
      effectiveAuthority: Authority.Observe,
    })

    expect(step).toEqual({
      _tag: 'Execute',
      action: operation === MutationOperation.Submit ? 'RECOVER_SUBMIT' : 'RECOVER_CANCEL',
      intentId: fixture.intent.intentId,
      observedAt,
    })
    expect(restrictions).toEqual([])
  })

  test('terminalizes an untouched PAPER remainder when its durable approval expires', async () => {
    const fixture = await executionLifecycleFixture()
    const riskExpiresAt = fixture.risk.evaluation.decision.expiresAt
    expect(riskExpiresAt < fixture.document.submissionCutoffAt).toBe(true)
    expect(expiredExecutionPlanTerminalReason(riskExpiresAt, riskExpiresAt, fixture.document.submissionCutoffAt)).toBe(
      CycleTerminalReason.Risk,
    )
    expect(
      expiredExecutionPlanTerminalReason(
        fixture.document.submissionCutoffAt,
        fixture.document.submissionCutoffAt,
        fixture.document.submissionCutoffAt,
      ),
    ).toBe(CycleTerminalReason.MissedSubmission)

    const record = storedIntent(fixture.intent, IntentState.Approved, fixture.document.createdAt)
    const step = await prepareStoredExecutionStep(fixture, record, undefined, riskExpiresAt)

    expect(step).toEqual({
      _tag: 'Block',
      reason: CycleTerminalReason.Risk,
      observedAt: riskExpiresAt,
    })
  })

  test('terminalizes an uncommitted execution intent at approval expiry before any durable commit', async () => {
    const fixture = await executionLifecycleFixture()
    const riskExpiresAt = fixture.risk.evaluation.decision.expiresAt
    let reads = 0
    let commits = 0
    const intentStore: IntentStoreService = intentStoreFixture({
      ...noProtection,
      commit: () =>
        Effect.sync(() => {
          commits += 1
          throw new Error('expired uncommitted execution intent must not reach durable commit')
        }),
      read: () =>
        Effect.sync(() => {
          reads += 1
          return Option.none()
        }),
    })
    const mutationStore = mutationStoreFixture({
      latest: () => Effect.as(Effect.void, undefined),
    })
    const authorityRestrictionStore: AuthorityRestrictionStoreShape = {
      restrictAuthority: () =>
        Effect.die(new Error('pre-commit expiry must not restrict authority before cycle block')),
    }
    const writerFence: WriterFenceService = {
      check: Effect.die(new Error('pre-commit expiry must not enter the writer fence')),
      transaction: () => Effect.die(new Error('pre-commit expiry must not open a writer-fenced transaction')),
    }

    const step = await Effect.runPromise(
      atTestTime(Date.parse(riskExpiresAt), () =>
        prepareNextMutationIntent({
          input: fixture.input,
          preparation: fixture.preparation,
          policy: fixture.policy,
          cycle: fixture.boundCycle,
          document: fixture.document,
          reconcile: Effect.die(new Error('pre-commit expiry must not reconcile or read the broker')),
        }),
      ).pipe(
        Effect.provideService(BrokerRead, decisionBrokerRead(calendarRead([]))),
        Effect.provideService(IntentStore, intentStore),
        Effect.provideService(MutationStore, mutationStore),
        withExecutionStores(unusedExecutionStores, authorityRestrictionStore),
        Effect.provideService(WriterFence, writerFence),
        withEmptyCandidateObservations,
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(step).toEqual({
      _tag: 'Block',
      reason: CycleTerminalReason.Risk,
      observedAt: riskExpiresAt,
    })
    expect(reads).toBe(1)
    expect(commits).toBe(0)
  })

  test('terminalizes a superseded execution generation after proving no mutation exists', async () => {
    const fixture = await executionLifecycleFixture()
    const observedAt = utcInstantFromEpochMillis(Date.parse(fixture.document.createdAt) + 1)
    let intentReads = 0
    let mutationReads = 0
    let commits = 0
    const intentStore: IntentStoreService = intentStoreFixture({
      ...noProtection,
      commit: () =>
        Effect.sync(() => {
          commits += 1
          throw new Error('superseded execution generation must not commit an intent')
        }),
      read: () =>
        Effect.sync(() => {
          intentReads += 1
          return Option.none()
        }),
    })
    const mutationStore = mutationStoreFixture({
      latest: () =>
        Effect.sync(() => {
          mutationReads += 1
          return undefined
        }),
    })

    const step = await Effect.runPromise(
      atTestTime(Date.parse(observedAt), () =>
        prepareNextMutationIntent({
          input: { ...fixture.input, authorityGenerationHash: 'f'.repeat(64) },
          preparation: fixture.preparation,
          policy: fixture.policy,
          cycle: fixture.boundCycle,
          document: fixture.document,
          reconcile: Effect.die(new Error('superseded execution generation must not reconcile or read the broker')),
        }),
      ).pipe(
        Effect.provideService(BrokerRead, decisionBrokerRead(calendarRead([]))),
        Effect.provideService(IntentStore, intentStore),
        Effect.provideService(MutationStore, mutationStore),
        withExecutionStores(unusedExecutionStores),
        Effect.provideService(WriterFence, {} as WriterFenceService),
        withEmptyCandidateObservations,
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(step).toEqual({
      _tag: 'Block',
      reason: CycleTerminalReason.ProvenanceMismatch,
      observedAt,
    })
    expect(intentReads).toBe(1)
    expect(mutationReads).toBe(2)
    expect(commits).toBe(0)
  })

  test('recovers superseded accepted and unknown submits and cancellations before provenance blocking', async () => {
    const fixture = await executionLifecycleFixture()
    const occurredAt = fixture.document.createdAt
    const observedAt = utcInstantFromEpochMillis(Date.parse(occurredAt) + 1_000)
    const supersededInput = { ...fixture.input, authorityGenerationHash: 'f'.repeat(64) }
    const driftedPolicy: Policy = {
      ...fixture.policy,
      maxOrderNotionalMicros: (BigInt(fixture.policy.maxOrderNotionalMicros) - 1n).toString(),
    }
    const accepted: MutationEvent = {
      schemaVersion: 'bayn.paper-mutation-event.v1',
      eventId: '1'.repeat(64),
      mutationId: '2'.repeat(64),
      intentId: fixture.intent.intentId,
      sequence: 2,
      operation: MutationOperation.Submit,
      eventType: MutationEventType.SubmitAccepted,
      requestHash: '3'.repeat(64),
      consistencyDelayMs: 1_000,
      brokerOrderId: 'superseded-accepted-order',
      occurredAt,
    }
    const { brokerOrderId: _supersededBrokerOrderId, ...acceptedWithoutBrokerOrderId } = accepted
    const unknown: MutationEvent = {
      ...acceptedWithoutBrokerOrderId,
      eventId: '4'.repeat(64),
      mutationId: '5'.repeat(64),
      eventType: MutationEventType.SubmitUnknown,
    }
    const cancelAccepted: MutationEvent = {
      ...accepted,
      eventId: '6'.repeat(64),
      mutationId: '7'.repeat(64),
      operation: MutationOperation.Cancel,
      eventType: MutationEventType.CancelAccepted,
      requestHash: '8'.repeat(64),
    }
    const cancelUnknown: MutationEvent = {
      ...cancelAccepted,
      eventId: '9'.repeat(64),
      mutationId: 'a'.repeat(64),
      eventType: MutationEventType.CancelUnknown,
    }
    const cancelRecovered: MutationEvent = {
      ...cancelAccepted,
      eventId: 'b'.repeat(64),
      mutationId: 'c'.repeat(64),
      sequence: 3,
      eventType: MutationEventType.RecoveryFound,
    }

    const execute = (action: 'RECOVER_SUBMIT' | 'RECOVER_CANCEL') =>
      ({ _tag: 'Execute', action, intentId: fixture.intent.intentId, observedAt }) as const
    const block = { _tag: 'Block', reason: CycleTerminalReason.ProvenanceMismatch, observedAt } as const
    const cases = [
      { submit: accepted, state: IntentState.Acknowledged, expected: execute('RECOVER_SUBMIT') },
      { submit: unknown, state: IntentState.Unknown, expected: execute('RECOVER_SUBMIT') },
      {
        submit: accepted,
        cancel: cancelAccepted,
        state: IntentState.Acknowledged,
        expected: execute('RECOVER_CANCEL'),
      },
      { submit: unknown, cancel: cancelUnknown, state: IntentState.Unknown, expected: execute('RECOVER_CANCEL') },
      { submit: accepted, state: IntentState.Terminal, outcome: TerminalOutcome.Filled, expected: block },
      {
        submit: accepted,
        cancel: cancelRecovered,
        state: IntentState.Terminal,
        outcome: TerminalOutcome.Canceled,
        expected: block,
      },
    ]
    for (const { submit, cancel, state, outcome, expected } of cases) {
      const step = await prepareStoredExecutionStep(
        fixture,
        storedIntent(fixture.intent, state, state === IntentState.Terminal ? observedAt : occurredAt, outcome),
        submit,
        observedAt,
        {
          input: supersededInput,
          policy: driftedPolicy,
          latestCancel: cancel,
          unknownMutationCount: state === IntentState.Unknown ? 1 : 0,
        },
      )
      expect(step).toEqual(expected)
    }

    expect(
      Result.getOrThrow(
        decidePreparedMutationRecovery(
          storedIntent(fixture.intent, IntentState.Terminal, observedAt, TerminalOutcome.Canceled).intent,
          accepted,
          cancelRecovered,
        ),
      ),
    ).toEqual({ _tag: 'NoRecovery' })
  })

  test('recovers old-policy mutation work before rejecting fresh work under the current policy', async () => {
    const fixture = await executionLifecycleFixture()
    const occurredAt = fixture.document.createdAt
    const observedAt = utcInstantFromEpochMillis(Date.parse(occurredAt) + 1_000)
    const driftedPolicy: Policy = {
      ...fixture.policy,
      maxOrderNotionalMicros: (BigInt(fixture.policy.maxOrderNotionalMicros) - 1n).toString(),
    }
    const accepted: MutationEvent = {
      schemaVersion: 'bayn.paper-mutation-event.v1',
      eventId: 'd'.repeat(64),
      mutationId: 'e'.repeat(64),
      intentId: fixture.intent.intentId,
      sequence: 2,
      operation: MutationOperation.Submit,
      eventType: MutationEventType.SubmitAccepted,
      requestHash: 'f'.repeat(64),
      consistencyDelayMs: 1_000,
      brokerOrderId: 'old-policy-accepted-order',
      occurredAt,
    }

    const recovery = await prepareStoredExecutionStep(
      fixture,
      storedIntent(fixture.intent, IntentState.Acknowledged, occurredAt),
      accepted,
      observedAt,
      { policy: driftedPolicy },
    )

    const plannedRecord = storedIntent(fixture.intent, IntentState.Planned, occurredAt)
    let commits = 0
    const intentStore: IntentStoreService = intentStoreFixture({
      ...noProtection,
      commit: () =>
        Effect.sync(() => {
          commits += 1
          throw new Error('policy drift must fail before a fresh intent re-commit')
        }),
      read: () => Effect.succeed(Option.some(plannedRecord)),
    })
    const mutationStore = mutationStoreFixture({
      latest: () => Effect.as(Effect.void, undefined),
    })
    const freshFailure = await Effect.runPromise(
      atTestTime(Date.parse(observedAt), () =>
        Effect.flip(
          prepareNextMutationIntent({
            input: fixture.input,
            preparation: fixture.preparation,
            policy: driftedPolicy,
            cycle: fixture.boundCycle,
            document: fixture.document,
            reconcile: Effect.die(
              new Error('policy drift must fail before reconciliation, broker reads, or fresh submission'),
            ),
          }),
        ),
      ).pipe(
        Effect.provideService(BrokerRead, decisionBrokerRead(calendarRead([]))),
        Effect.provideService(IntentStore, intentStore),
        Effect.provideService(MutationStore, mutationStore),
        withExecutionStores(unusedExecutionStores),
        Effect.provideService(WriterFence, {} as WriterFenceService),
        withEmptyCandidateObservations,
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(recovery).toEqual({
      _tag: 'Execute',
      action: 'RECOVER_SUBMIT',
      intentId: fixture.intent.intentId,
      observedAt,
    })
    expect(freshFailure).toMatchObject({
      _tag: 'CycleRunnerError',
      failure: 'contract',
      message: 'current source-controlled execution risk policy changed from the durable decision binding',
    })
    expect(commits).toBe(0)
  })

  test('terminalizes a known rejected PAPER intent without waiting for cutoff', async () => {
    const fixture = await executionLifecycleFixture()
    const rejectedAt = utcInstantFromEpochMillis(Date.parse(fixture.document.createdAt) + 1_000)
    expect(rejectedAt < fixture.risk.evaluation.decision.expiresAt).toBe(true)
    const record = storedIntent(fixture.intent, IntentState.Terminal, rejectedAt, TerminalOutcome.Rejected)
    const rejected: MutationEvent = {
      schemaVersion: 'bayn.paper-mutation-event.v1',
      eventId: 'a'.repeat(64),
      mutationId: 'b'.repeat(64),
      intentId: fixture.intent.intentId,
      sequence: 2,
      operation: MutationOperation.Submit,
      eventType: MutationEventType.SubmitRejected,
      requestHash: 'c'.repeat(64),
      consistencyDelayMs: 1_000,
      requestId: 'paper-rejected-request',
      responseStatus: 422,
      responseContentHash: 'd'.repeat(64),
      occurredAt: rejectedAt,
    }
    const restrictions: { readonly reason: string; readonly updatedAt: string }[] = []

    const step = await prepareStoredExecutionStep(fixture, record, rejected, rejectedAt, {
      onRestriction: (reason, updatedAt) => restrictions.push({ reason, updatedAt }),
    })

    expect(step).toEqual({
      _tag: 'Block',
      reason: CycleTerminalReason.Risk,
      observedAt: rejectedAt,
    })
    expect(restrictions).toHaveLength(1)
    expect(restrictions[0]).toMatchObject({
      updatedAt: rejectedAt,
    })
    expect(restrictions[0]?.reason).toContain(`intent ${fixture.intent.intentId} ended REJECTED`)
  })

  test('computes resting v59 DAY entry working window strictly bounded by immutable ceilings', () => {
    const base = Date.parse('2026-12-24T14:33:00.000Z')
    const iso = (offsetMs: number) => utcInstantFromEpochMillis(base + offsetMs)
    const common = {
      submissionCutoffAt: iso(600_000),
      documentExpiresAt: iso(600_000),
      riskDecisionExpiresAt: iso(4_449), // entry quote + 10s elapsed ~0.2s after submit
      riskDecisionDecidedAt: iso(3_396),
      intentCreatedAt: iso(3_447),
      intentTimeInForce: TimeInForce.Day,
      decisionTtlMs: 300_000,
      maxIntentAgeMs: 300_000,
      isV59ProtectedEntry: true,
    } as const

    // SubmitAccepted anchors the 30s resting window even when riskDecisionExpiresAt already passed.
    expect(
      executionPendingEntryExpiresAt({
        ...common,
        latestSubmit: { eventType: MutationEventType.SubmitAccepted, occurredAt: iso(4_626) },
      }),
    ).toBe(iso(4_626 + v59RestingDayEntryWorkingWindowMs))

    // Non-v59, IOC, or missing latestSubmit strictly retain executionSubmitExpiresAt.
    expect(
      executionPendingEntryExpiresAt({
        ...common,
        isV59ProtectedEntry: false,
        latestSubmit: { eventType: MutationEventType.SubmitAccepted, occurredAt: iso(4_626) },
      }),
    ).toBe(common.riskDecisionExpiresAt)
    expect(
      executionPendingEntryExpiresAt({
        ...common,
        intentTimeInForce: TimeInForce.ImmediateOrCancel,
        latestSubmit: { eventType: MutationEventType.SubmitAccepted, occurredAt: iso(4_626) },
      }),
    ).toBe(common.riskDecisionExpiresAt)
    expect(executionPendingEntryExpiresAt(common)).toBe(common.riskDecisionExpiresAt)

    // Crash-recovery RecoveryFound anchors to intentCreatedAt, never extending on a late recovery timestamp.
    expect(
      executionPendingEntryExpiresAt({
        ...common,
        latestSubmit: { eventType: MutationEventType.RecoveryFound, occurredAt: iso(120_000) },
      }),
    ).toBe(iso(3_447 + v59RestingDayEntryWorkingWindowMs))

    // Submission cutoff, documentExpiresAt, decisionTtlMs, and maxIntentAgeMs all cap the window.
    expect(
      executionPendingEntryExpiresAt({
        ...common,
        submissionCutoffAt: iso(15_000),
        latestSubmit: { eventType: MutationEventType.SubmitAccepted, occurredAt: iso(4_626) },
      }),
    ).toBe(iso(15_000))
    expect(
      executionPendingEntryExpiresAt({
        ...common,
        documentExpiresAt: iso(14_000),
        latestSubmit: { eventType: MutationEventType.SubmitAccepted, occurredAt: iso(4_626) },
      }),
    ).toBe(iso(14_000))
    expect(
      executionPendingEntryExpiresAt({
        ...common,
        decisionTtlMs: 10_000,
        latestSubmit: { eventType: MutationEventType.SubmitAccepted, occurredAt: iso(4_626) },
      }),
    ).toBe(iso(3_396 + 10_000))
    expect(
      executionPendingEntryExpiresAt({
        ...common,
        maxIntentAgeMs: 12_000,
        latestSubmit: { eventType: MutationEventType.SubmitAccepted, occurredAt: iso(4_626) },
      }),
    ).toBe(iso(3_447 + 12_000))

    // Malformed timestamps fail closed to executionSubmitExpiresAt.
    expect(
      executionPendingEntryExpiresAt({
        ...common,
        latestSubmit: { eventType: MutationEventType.SubmitAccepted, occurredAt: 'not-a-timestamp' },
      }),
    ).toBe(common.riskDecisionExpiresAt)
  })

  test('keeps a submitted v59 DAY entry open past quote expiry and cancels at SubmitAccepted + 30s', async () => {
    const fixture = await executionLifecycleFixture()
    const baseStrategy = fixture.document.strategyDecision
    if (baseStrategy?.schemaVersion !== 'bayn.jev-entry-target.v7') throw new Error('Expected a Jev entry document')
    const v59Document = {
      ...fixture.document,
      strategyDecision: {
        ...baseStrategy,
        evidence: {
          ...baseStrategy.evidence,
          observation: {
            ...baseStrategy.evidence.observation,
            protocol: candidateJevProtocolV59Document,
          },
        },
      },
    } as typeof fixture.document
    const riskExpiresAt = fixture.risk.evaluation.decision.expiresAt
    const acceptedAt = utcInstantFromEpochMillis(Date.parse(fixture.document.createdAt) + 1_000)
    const workingDeadline = utcInstantFromEpochMillis(Date.parse(acceptedAt) + v59RestingDayEntryWorkingWindowMs)
    expect(riskExpiresAt < workingDeadline).toBe(true)
    expect(workingDeadline < fixture.document.submissionCutoffAt).toBe(true)

    const accepted: MutationEvent = acceptedSubmit(fixture.intent, 'v59-resting-day-order', acceptedAt)
    const pending = Result.getOrThrow(decidePreparedMutationIntent(fixture.intent, accepted))
    if (pending._tag !== 'Pending') throw new Error('Expected acknowledged pending DAY order')
    const record: StoredIntent = {
      ...storedIntent(fixture.intent, IntentState.Acknowledged, acceptedAt),
      intent: {
        ...fixture.intent,
        state: IntentState.Acknowledged,
        riskDecisionId: fixture.risk.evaluation.decision.decisionId,
      },
      decision: fixture.risk.evaluation.decision,
    }

    // Pre-submit path MUST still block at riskDecisionExpiresAt.
    const preSubmit = await prepareStoredExecutionStep(
      fixture,
      storedIntent(fixture.intent, IntentState.Approved, fixture.document.createdAt),
      undefined,
      riskExpiresAt,
      { document: v59Document },
    )
    expect(preSubmit).toEqual({ _tag: 'Block', reason: CycleTerminalReason.Risk, observedAt: riskExpiresAt })

    // Post-submit StableOpen v59 DAY stays open past quote expiry up to SubmitAccepted + 29_999ms.
    for (const observedAt of [riskExpiresAt, utcInstantFromEpochMillis(Date.parse(workingDeadline) - 1)]) {
      const step = await prepareStoredExecutionStep(fixture, record, accepted, observedAt, {
        document: v59Document,
        reconciledOrders: [{ ...pending.order, observedAt }],
      })
      expect(step).toEqual({ _tag: 'Wait', observedAt, waitReason: 'intent-nonterminal' })
    }

    // Partial fill during the resting window still cancels immediately.
    const partialAt = utcInstantFromEpochMillis(Date.parse(riskExpiresAt) + 500)
    const partialStep = await prepareStoredExecutionStep(fixture, record, accepted, partialAt, {
      document: v59Document,
      reconciledOrders: [
        { ...pending.order, observedAt: partialAt, status: OrderStatus.PartiallyFilled, filledQuantityAtoms: '1' },
      ],
    })
    expect(partialStep).toEqual({
      _tag: 'Execute',
      action: 'CANCEL',
      intentId: fixture.intent.intentId,
      observedAt: partialAt,
    })

    // Exact working deadline cancels cleanly.
    const expiredStep = await prepareStoredExecutionStep(fixture, record, accepted, workingDeadline, {
      document: v59Document,
      reconciledOrders: [{ ...pending.order, observedAt: workingDeadline }],
    })
    expect(expiredStep).toEqual({
      _tag: 'Execute',
      action: 'CANCEL',
      intentId: fixture.intent.intentId,
      observedAt: workingDeadline,
    })

    // prepareExpiredEntryCancellation mirrors the exact same boundary.
    const requestBody = Result.getOrThrow(orderRequestBody(fixture.intent))
    const rawParent: RawBrokerOrder = {
      accountId: fixture.intent.accountId,
      brokerOrderId: 'v59-resting-day-order',
      clientOrderId: fixture.intent.clientOrderId,
      createdAt: fixture.intent.createdAt,
      assetId: 'v59-resting-asset',
      assetClass: AssetClass.UsEquity,
      symbol: fixture.intent.symbol,
      quantityAtoms: fixture.intent.quantityAtoms,
      filledQuantityAtoms: '0',
      orderClass:
        requestBody.order_class === 'bracket'
          ? OrderClass.Bracket
          : requestBody.order_class === 'oco'
            ? OrderClass.OneCancelsOther
            : OrderClass.Simple,
      orderType: requestBody.type,
      side: requestBody.side,
      timeInForce: requestBody.time_in_force,
      limitPriceMicros: fixture.intent.limitPriceMicros,
      status: RawOrderStatus.New,
      extendedHours: requestBody.extended_hours,
      observedAt: acceptedAt,
    }
    const protection = fixture.intent.protection
    const rawOrder: RawBrokerOrder =
      protection?._tag !== 'Bracket'
        ? rawParent
        : {
            ...rawParent,
            legs: [
              {
                ...rawParent,
                brokerOrderId: 'v59-resting-profit',
                parentBrokerOrderId: rawParent.brokerOrderId,
                clientOrderId: 'v59-profit-child',
                side: RawOrderSide.Sell,
                status: RawOrderStatus.Held,
                limitPriceMicros: protection.profitLimitPriceMicros,
              },
              {
                ...rawParent,
                brokerOrderId: 'v59-resting-stop',
                parentBrokerOrderId: rawParent.brokerOrderId,
                clientOrderId: 'v59-stop-child',
                side: RawOrderSide.Sell,
                status: RawOrderStatus.Held,
                orderType: RawOrderType.StopLimit,
                stopPriceMicros: protection.stopPriceMicros,
                limitPriceMicros: protection.stopLimitPriceMicros,
              },
            ],
          }
    const runContainment = (observedAt: string) =>
      Effect.runPromise(
        atTestTime(Date.parse(observedAt), () =>
          prepareExpiredEntryCancellation(
            fixture.input,
            fixture.boundCycle,
            v59Document,
            observedAt,
            fixture.policy.maxBrokerStateAgeMs,
            2,
            { decisionTtlMs: fixture.policy.decisionTtlMs, maxIntentAgeMs: fixture.policy.maxIntentAgeMs },
          ),
        ).pipe(
          Effect.provideService(
            IntentStore,
            intentStoreFixture({ ...noProtection, read: () => Effect.succeed(Option.some(record)) }),
          ),
          Effect.provideService(
            MutationStore,
            mutationStoreFixture({
              latest: (_id, op) => Effect.succeed(op === MutationOperation.Submit ? accepted : undefined),
            }),
          ),
          Effect.provideService(BrokerRead, {
            ...decisionBrokerRead(calendarRead([])),
            orderByClientId: () =>
              Effect.succeed({
                value: {
                  ...rawOrder,
                  observedAt,
                  ...(rawOrder.legs === undefined
                    ? {}
                    : { legs: rawOrder.legs.map((leg) => ({ ...leg, observedAt })) }),
                },
                evidence: {
                  requestId: 'v59-resting-lookup',
                  status: 200,
                  contentHash: '9'.repeat(64),
                  observedAt,
                },
              }),
          }),
          Effect.provide(TestClock.layer()),
        ),
      )

    expect(await runContainment(utcInstantFromEpochMillis(Date.parse(workingDeadline) - 1))).toBeUndefined()
    expect(await runContainment(workingDeadline)).toMatchObject({
      _tag: 'Execute',
      action: 'CANCEL',
      intentId: fixture.intent.intentId,
      observedAt: workingDeadline,
    })
  })
})
