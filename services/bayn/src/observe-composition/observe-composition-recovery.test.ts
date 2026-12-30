import * as executionCycleModule from './execution-cycle'
import { atTestTime } from '../effect-test-support'
import {
  cycleStoreFixture,
  intentStoreFixture,
  mutationStoreFixture,
  noProtection,
  withFixtureCycleStore,
  withFixtureIntentStore,
  withFixtureMutationStore,
} from '../testing/execution-stores.test-support'
import {
  AssetClass,
  OrderClass,
  OrderSide as RawOrderSide,
  OrderStatus as RawOrderStatus,
  OrderType as RawOrderType,
  type Order as RawBrokerOrder,
  BrokerRead,
  type BrokerReadShape,
} from '../broker/alpaca/model'
import { prepareExpiredEntryCancellation, prepareMutationIntent } from './mutation-intent-interpreter'
import { cancellationIdentity, decideRecoverySuccess } from '../execution/coordinator-decisions'
import { recover as recoverMutation } from '../execution/coordinator'
import { CandidateObservationStore } from './candidate-observation'
import { expect, spyOn, test } from 'bun:test'
import { Clock, Effect, Exit, Option, Result } from 'effect'
import { TestClock } from 'effect/testing'
import { fixtureProtocol } from '../testing/runtime-fixtures'
import {
  sourceWaitReconciliationVersion,
  reconciliationForPreparation,
  recoveryFirstCycleNextDelayMs,
} from './recovery-driver'
import { decideUnboundExecutionCycleTerminalization, executionMutationSubmissionAllowed } from './execution-cycle'
import { BrokerReadError, BrokerReadErrorKind } from '../broker/alpaca/failures'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import { orderRequestBody } from '../broker/alpaca-mutations/decisions'
import { CycleState, CycleTerminalReason } from '../cycle/model'
import { CycleStore, type CycleStoreShape } from '../cycle/store/model'
import { ExecutionStoreError, type ReconciliationStoreShape } from '../db/execution-store/contract'
import { IntentStore, type IntentStoreService, type StoredIntent } from '../execution/intents/domain'
import {
  MutationEventType,
  MutationStore,
  MutationStoreError,
  type MutationEvent,
  type MutationStoreShape,
} from '../execution/mutations/model'
import type { ExecutionProgram } from '../execution/runtime-program'
import { WriterFence } from '../execution/writer-fence'
import { canonicalHashV1Result } from '../hash'
import { unusedEntryExpiresAt } from '../cycle/entry-admission'
import { buildMutationShadowCycleDecision } from './decision-builder'
import { makeMutationAutonomousCycleStartup as makeMutationAutonomousCycleStartupProduction } from './startup'
import {
  Authority,
  IntentState,
  KillState,
  OrderSide,
  OrderStatus,
  OrderType,
  ReconciliationStatus,
  TerminalOutcome,
  TimeInForce,
  type Order,
  type Position,
} from '../execution/contracts'
import type { ReconciliationPassResult } from '../reconciler'
import { currentUtcInstant, utcInstantFromEpochMillis } from '../time'
import {
  accountId,
  decodeFixtureCycle,
  generationHash,
  reconciledAt,
  evaluatedAt,
  withExecutionStores,
  withEmptyCandidateObservations,
  provideJevTestServices,
  currentIntradayRuntime,
  cycle,
  heldPosition,
  acceptedSubmit,
  reconciliationResult,
  calendarRead,
  decisionBrokerRead,
  makeExactReconciliationServices,
  sandboxExecutionProgram,
  executionLifecycleFixture,
  fixtureRecoveryDriver,
  reconciliationResultAt,
  storedIntent,
} from './observe-composition-harness.test-support'

test('recovery receipt bounds retain reconciliation and post-mutation consistency deadlines', () => {
  expect(recoveryFirstCycleNextDelayMs({ reconciliationIntervalMs: 30_000 })).toBe(30_000)
  expect(recoveryFirstCycleNextDelayMs({ reconciliationIntervalMs: 30_000, postMutationDelayMs: 1_000 })).toBe(1_000)
})

const entryCutoff = '2026-09-04T17:00:00.000Z'
const closeCutoff = '2026-09-06T20:00:00.000Z'
const closeOnlyCutoff = '2026-09-11T20:00:00.000Z'
const closeOnlyBeforeCutoff = '2026-09-11T19:55:00.000Z'

test.each([
  ['Mutation', 'ENTRY', entryCutoff, '2026-09-04T16:59:59.000Z', true],
  ['Mutation', 'ENTRY', entryCutoff, entryCutoff, false],
  ['Mutation', 'CLOSE', closeCutoff, '2026-09-04T17:05:00.000Z', true],
  ['Mutation', 'CLOSE', closeCutoff, closeCutoff, false],
  ['CloseOnly', 'ENTRY', closeOnlyCutoff, closeOnlyBeforeCutoff, false],
  ['CloseOnly', 'CLOSE', closeOnlyCutoff, closeOnlyBeforeCutoff, true],
  ['RecoveryOnly', 'CLOSE', closeOnlyCutoff, closeOnlyBeforeCutoff, false],
  ['CloseOnly', 'CLOSE', closeOnlyCutoff, closeOnlyCutoff, false],
] as const)(
  'allows %s %s submission (cutoff %s, observed %s): %s',
  (capability, phase, submissionCutoffAt, observedAt, allowed) => {
    expect(executionMutationSubmissionAllowed({ capability, phase, submissionCutoffAt, observedAt })).toBe(allowed)
  },
)

test.each(['RecoveryOnly', 'CloseOnly', 'Mutation'] as const)(
  '%s preserves an untouched native cycle only through its admission lease',
  (capability) => {
    for (const observedAt of [cycle.createdAt, utcInstantFromEpochMillis(unusedEntryExpiresAt(cycle) - 1)]) {
      expect(decideUnboundExecutionCycleTerminalization({ capability, observedAt, cycle })).toBeUndefined()
    }
    expect(
      decideUnboundExecutionCycleTerminalization({ capability, observedAt: cycle.window.submissionCutoffAt, cycle }),
    ).toBe(CycleTerminalReason.UnusedEntryExpired)
  },
)

test('preservation does not include a partially bound snapshot', () => {
  expect(
    decideUnboundExecutionCycleTerminalization({
      capability: 'RecoveryOnly',
      observedAt: cycle.window.submissionOpenAt,
      cycle: { ...cycle, bindings: { snapshotId: 'a'.repeat(64) } },
    }),
  ).toBe(CycleTerminalReason.Authority)
})

test.each(['RecoveryOnly', 'CloseOnly'] as const)(
  '%s startup preserves its open unbound cycle without discovering a replacement',
  async (executionMode) => {
    const observedAt = evaluatedAt
    const terminalCycle = decodeFixtureCycle({
      ...cycle,
      state: CycleState.Blocked,
      terminalReason: CycleTerminalReason.Authority,
      stateVersion: cycle.stateVersion + 1,
      updatedAt: observedAt,
      terminalAt: observedAt,
    })
    let blockCount = 0
    const cycleStore: CycleStoreShape = cycleStoreFixture({
      readOldestUnfinished: () => Effect.succeed(blockCount === 0 ? Option.some(cycle) : Option.none()),
      block: (cycleId, reason, blockedAt) =>
        Effect.sync(() => {
          blockCount += 1
          expect({ cycleId, reason, blockedAt }).toEqual({
            cycleId: cycle.identity.cycleId,
            reason: CycleTerminalReason.Authority,
            blockedAt: observedAt,
          })
          return { cycle: terminalCycle, changed: true }
        }),
    })
    const reconciliationServices = makeExactReconciliationServices()
    const executionStore = reconciliationServices.executionStore

    const advances = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(observedAt))
        const driverEffect = yield* makeMutationAutonomousCycleStartupProduction(
          {
            accountId,
            authorityGenerationHash: generationHash,
            reconciliationIntervalMs: 30_000,
            reconciliationPassTimeoutMs: 30_000,
            strategy: currentIntradayRuntime,
            executionProgram: sandboxExecutionProgram(),
          },
          executionMode,
          buildMutationShadowCycleDecision,
        )({
          cycleBindingId: cycle.identity.qualificationRunId,
          recordPass: () => Effect.void,
        })
        const driver = yield* driverEffect
        const blocked = yield* driver.advance
        const waiting = yield* driver.advance
        return { blocked, waiting }
      }).pipe(
        Effect.provideService(BrokerRead, reconciliationServices.brokerRead),
        Effect.provideService(CycleStore, cycleStore),
        withExecutionStores(executionStore),
        withFixtureIntentStore(),
        withFixtureMutationStore(),
        Effect.provideService(WriterFence, reconciliationServices.writerFence),
        withEmptyCandidateObservations,
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(advances.blocked.result).toEqual({ outcome: 'WINDOW_CLOSED', observedAt })
    expect(advances.waiting.result).toEqual({ outcome: 'WINDOW_CLOSED', observedAt })
    expect(blockCount).toBe(0)
  },
)

test('preserves execution authority after the next bound-cycle reconciliation fails transiently', async () => {
  const fixture = await executionLifecycleFixture()
  const reconciliationServices = makeExactReconciliationServices(Authority.Execution)
  const transientRead = new BrokerReadError({
    operation: 'account',
    kind: BrokerReadErrorKind.Transport,
    message: 'injected transient bound-cycle account read failure',
    retryable: true,
  })
  let accountReads = 0
  let authorityRestrictions = 0
  const brokerRead: BrokerReadShape = {
    ...reconciliationServices.brokerRead,
    account: Effect.suspend(() => {
      accountReads += 1
      return accountReads === 1 ? reconciliationServices.brokerRead.account : Effect.fail(transientRead)
    }),
    marketCalendar: calendarRead([]),
  }
  const executionStore = {
    ...reconciliationServices.executionStore,
    restrictAuthority: () =>
      Effect.sync(() => {
        authorityRestrictions += 1
      }),
  }
  const cycleStore = cycleStoreFixture({
    readDecisionDocument: () => Effect.succeed(Option.some(fixture.document)),
    readOldestUnfinished: () => Effect.succeed(Option.some(fixture.boundCycle)),
  })
  const storedIntents = new Map(
    fixture.intents.map((intent) => [
      intent.intentId,
      storedIntent(intent, IntentState.Terminal, intent.createdAt, TerminalOutcome.Filled),
    ]),
  )
  const intentStore: IntentStoreService = intentStoreFixture({
    ...noProtection,
    commit: (intent) =>
      Effect.sync(() => {
        const record = storedIntents.get(intent.intentId)
        if (record === undefined) throw new Error('bound intent is missing from the fixture store')
        return { record, deduplicated: true }
      }),
    read: (intentId) => Effect.succeed(Option.fromNullishOr(storedIntents.get(intentId))),
  })
  const mutationStore = mutationStoreFixture({
    latest: () => Effect.as(Effect.void, undefined),
  })

  const advance = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(evaluatedAt))
      const driverEffect = yield* makeMutationAutonomousCycleStartupProduction(
        fixture.input,
        'Mutation',
        buildMutationShadowCycleDecision,
      )({
        cycleBindingId: fixture.boundCycle.identity.qualificationRunId,
        recordPass: () => Effect.void,
      })
      const driver = yield* driverEffect
      const first = yield* driver.advance
      expect(first.observation).toMatchObject({
        result: 'SUCCESS',
        recoveryAction: 'WAITING',
        waitReason: 'reconciliation-not-later',
      })
      return yield* driver.advance
    }).pipe(
      Effect.provideService(BrokerRead, brokerRead),
      Effect.provideService(CycleStore, cycleStore),
      withExecutionStores(executionStore),
      Effect.provideService(IntentStore, intentStore),
      Effect.provideService(MutationStore, mutationStore),
      Effect.provideService(WriterFence, reconciliationServices.writerFence),
      withEmptyCandidateObservations,
      provideJevTestServices,
      Effect.provide(TestClock.layer()),
    ),
  )

  expect(advance.observation).toMatchObject({
    result: 'FAILURE',
    message: 'same-pass broker reconciliation read failed: injected transient bound-cycle account read failure',
  })
  expect(accountReads).toBe(2)
  expect(authorityRestrictions).toBe(0)
})

test('a source wait supplies its version only while the exact flat reconciliation is fresh', () => {
  const exact = reconciliationResult()
  const authority = exact.riskContext.authority
  if (authority === null) throw new Error('fixture requires authority')
  const position: Position = heldPosition()
  const order: Order = {
    schemaVersion: 'bayn.order.v3',
    accountId,
    brokerOrderId: 'source-retry-order',
    clientOrderId: 'source-retry-client',
    symbol: 'NVDA',
    side: OrderSide.Buy,
    orderType: OrderType.Limit,
    timeInForce: TimeInForce.Day,
    quantityAtoms: '1000000000',
    filledQuantityAtoms: '0',
    limitPriceMicros: '100000000',
    status: OrderStatus.New,
    observedAt: reconciledAt,
  }
  const now = Date.parse(reconciledAt)
  const supported = (facts: ReconciliationPassResult, at = now, age = 30_000) =>
    sourceWaitReconciliationVersion(facts, at, age) !== undefined
  expect(sourceWaitReconciliationVersion(exact, now, 30_000)).toEqual({
    reconciliationId: exact.report.reconciliation.reconciliationId,
    reconciledAt: exact.report.reconciliation.reconciledAt,
    authorityGenerationHash: authority.generationHash,
    authorityVersion: authority.version,
  })
  expect(supported(exact)).toBe(true)
  expect(supported(exact, now + 29_999)).toBe(true)
  expect(supported(exact, now + 30_000)).toBe(false)
  expect(supported(exact, now - 1)).toBe(false)
  expect(supported(exact, now, 0)).toBe(false)
  expect(supported({ ...exact, riskContext: { ...exact.riskContext, unknownMutationCount: 1 } })).toBe(false)
  expect(
    supported({
      ...exact,
      riskContext: { ...exact.riskContext, authorityObservedAt: new Date(now + 1).toISOString() },
    }),
  ).toBe(false)
  expect(
    supported({ ...exact, report: { ...exact.report, metrics: { ...exact.report.metrics, accountingExact: false } } }),
  ).toBe(false)
  expect(
    supported({
      ...exact,
      report: {
        ...exact.report,
        reconciliation: { ...exact.report.reconciliation, status: ReconciliationStatus.Discrepancy },
      },
    }),
  ).toBe(false)
  expect(supported({ ...exact, brokerState: { ...exact.brokerState, unknownOrderCount: 1 } })).toBe(false)
  expect(supported({ ...exact, brokerState: { ...exact.brokerState, positions: [position] } })).toBe(false)
  for (const status of [OrderStatus.New, OrderStatus.Pending, OrderStatus.PartiallyFilled])
    expect(supported({ ...exact, brokerState: { ...exact.brokerState, orders: [{ ...order, status }] } })).toBe(false)
  for (const status of [OrderStatus.Filled, OrderStatus.Canceled, OrderStatus.Expired, OrderStatus.Rejected])
    expect(supported({ ...exact, brokerState: { ...exact.brokerState, orders: [{ ...order, status }] } })).toBe(true)
})

test('one preparation pass reuses fresh reconciliation and refreshes on age or authority change', async () => {
  let reads = 0
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(reconciledAt))
      const initial = reconciliationResult()
      if (initial.riskContext.authority === null) throw new Error('fixture authority missing')
      let authority = initial.riskContext.authority
      const { read } = yield* reconciliationForPreparation(
        initial,
        Effect.gen(function* () {
          reads += 1
          const now = yield* currentUtcInstant
          return {
            ...initial,
            brokerState: {
              ...initial.brokerState,
              account: { ...initial.brokerState.account, observedAt: now },
              positionsObservedAt: now,
              ordersObservedAt: now,
            },
            report: { ...initial.report, reconciliation: { ...initial.report.reconciliation, reconciledAt: now } },
            riskContext: { ...initial.riskContext, authority, authorityObservedAt: now },
          } satisfies ReconciliationPassResult
        }),
        Effect.sync(() => authority),
        1000,
      )
      expect(yield* read).toBe(initial)
      expect(yield* read).toBe(initial)
      expect(reads).toBe(0)
      yield* TestClock.adjust(1000)
      yield* read
      expect(reads).toBe(1)
      yield* read
      expect(reads).toBe(1)
      if (authority === null) throw new Error('fixture authority missing')
      authority = { ...authority, version: authority.version + 1, kill: KillState.Active, effective: Authority.Observe }
      yield* read
      expect(reads).toBe(2)
      const { read: nextPass } = yield* reconciliationForPreparation(
        undefined,
        Effect.sync(() => {
          reads += 1
          return initial
        }),
        Effect.sync(() => authority),
        1000,
      )
      yield* nextPass
      expect(reads).toBe(3)
    }).pipe(Effect.provide(TestClock.layer())),
  )
})

test.each(['read', 'readForPricing'] as const)(
  'preparation %s propagates authority read failure without reusing preflight or refreshing',
  async (operation) => {
    const failure = new ExecutionStoreError({
      operation: 'authority',
      failure: 'invariant',
      message: 'durable authority state is missing',
    })
    let authorityReads = 0
    let refreshes = 0
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const cache = yield* reconciliationForPreparation(
          reconciliationResult(),
          Effect.sync(() => {
            refreshes += 1
            return reconciliationResult()
          }),
          Effect.sync(() => {
            authorityReads += 1
          }).pipe(Effect.andThen(Effect.fail(failure))),
          30_000,
        )
        return yield* (
          operation === 'read' ? cache.read.pipe(Effect.asVoid) : cache.readForPricing(1_000).pipe(Effect.asVoid)
        ).pipe(Effect.result)
      }),
    )
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) expect(result.failure).toBe(failure)
    expect(authorityReads).toBe(1)
    expect(refreshes).toBe(0)
  },
)

test('reconciliationForPreparation preserves preflight across failed readAuthority and invalidates stale cache on failed refresh', async () => {
  const initial = reconciliationResult()
  if (initial.riskContext.authority === null) throw new Error('fixture authority missing')
  const authority = initial.riskContext.authority
  const authFailure = new ExecutionStoreError({
    operation: 'authority',
    failure: 'query',
    message: 'transient authority failure',
  })
  const refreshFailure = new ExecutionStoreError({
    operation: 'reconciliation',
    failure: 'query',
    message: 'transient refresh failure',
  })
  let authCalls = 0
  let refreshCalls = 0
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(reconciledAt))
      const cache = yield* reconciliationForPreparation(
        initial,
        Effect.suspend(() => {
          refreshCalls += 1
          if (refreshCalls === 1) return Effect.fail(refreshFailure)
          return currentUtcInstant.pipe(
            Effect.map((now) => ({
              ...initial,
              brokerState: {
                ...initial.brokerState,
                account: { ...initial.brokerState.account, observedAt: now },
                positionsObservedAt: now,
                ordersObservedAt: now,
              },
              report: { ...initial.report, reconciliation: { ...initial.report.reconciliation, reconciledAt: now } },
              riskContext: { ...initial.riskContext, authority, authorityObservedAt: now },
            })),
          )
        }),
        Effect.suspend(() => {
          authCalls += 1
          return authCalls === 1 ? Effect.fail(authFailure) : Effect.succeed(authority)
        }),
        1_000,
      )
      // Failed authority read must NOT consume PreflightFresh.
      expect(yield* cache.read.pipe(Effect.result)).toEqual(Result.fail(authFailure))
      expect(refreshCalls).toBe(0)
      // Subsequent read still uses the preserved preflight even if clock aged slightly past maximumAgeMs.
      yield* TestClock.adjust(2_000)
      expect(yield* cache.read).toBe(initial)
      expect(refreshCalls).toBe(0)
      // Failed refresh invalidates stale cache; a follow-up read even before age expiry must refresh again.
      expect(yield* cache.refresh.pipe(Effect.result)).toEqual(Result.fail(refreshFailure))
      expect(refreshCalls).toBe(1)
      yield* TestClock.setTime(Date.parse(reconciledAt))
      const fresh = yield* cache.read
      expect(refreshCalls).toBe(2)
      expect(fresh).not.toBe(initial)
    }).pipe(Effect.provide(TestClock.layer())),
  )
})

test.each([19_999, 20_000, 29_999])('pricing reserves quote headroom when cached facts are %sms old', async (ageMs) => {
  let refreshes = 0
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(evaluatedAt))
      const initial = reconciliationResultAt(utcInstantFromEpochMillis(Date.parse(evaluatedAt) - ageMs))
      const current = reconciliationResultAt(evaluatedAt)
      if (current.riskContext.authority === null) throw new Error('fixture authority missing')
      const cache = yield* reconciliationForPreparation(
        initial,
        Effect.sync(() => {
          refreshes += 1
          return current
        }),
        Effect.succeed(current.riskContext.authority),
        30_000,
      )
      // Pricing cannot use the ordinary preflight first-use exception.
      const priced = yield* cache.readForPricing(fixtureProtocol.maximumQuoteAgeMs)
      expect(priced.reconciliation).toBe(ageMs < 20_000 ? initial : current)
      expect(priced.freshUntil).toBeGreaterThan(Date.parse(evaluatedAt) + fixtureProtocol.maximumQuoteAgeMs)
      yield* TestClock.adjust(2_000)
      expect(yield* cache.read).toBe(priced.reconciliation)
      expect(refreshes).toBe(ageMs < 20_000 ? 0 : 1)
      yield* TestClock.setTime(Date.parse(priced.reconciliation.brokerState.account.observedAt) + 30_000)
      yield* cache.read
      expect(refreshes).toBe(ageMs < 20_000 ? 1 : 2)
    }).pipe(Effect.provide(TestClock.layer())),
  )
})

test.each([20_000, 25_000, 29_999, 30_000, 35_000])(
  'pricing and follow-up reads reuse broker-valid facts %sms old within one preparation',
  async (ageMs) => {
    let refreshes = 0
    await Effect.runPromise(
      Effect.gen(function* () {
        const now = Date.parse(evaluatedAt)
        yield* TestClock.setTime(now)
        const initial = reconciliationResultAt(utcInstantFromEpochMillis(now - ageMs))
        if (initial.riskContext.authority === null) throw new Error('fixture authority missing')
        const cache = yield* reconciliationForPreparation(
          initial,
          Effect.gen(function* () {
            refreshes += 1
            yield* TestClock.adjust(9_642)
            return reconciliationResultAt(yield* currentUtcInstant)
          }),
          Effect.succeed(initial.riskContext.authority),
          300_000,
        )
        const priced = yield* cache.readForPricing(10_000)
        expect(priced.reconciliation).toBe(initial)
        expect(priced.freshUntil).toBe(now - ageMs + 300_000)
        expect(yield* Clock.currentTimeMillis).toBe(now)
        expect(refreshes).toBe(0)
        yield* TestClock.adjust(30_000)
        yield* cache.read
        expect(refreshes).toBe(0)
        yield* TestClock.setTime(now - ageMs + 300_000)
        yield* cache.read
        expect(refreshes).toBe(1)
      }).pipe(Effect.provide(TestClock.layer())),
    )
  },
)

test.each([
  'old-observations',
  'commit-latency',
  'authority-latency',
  'future',
  'missing',
  'generation',
  'version',
] as const)('pricing rechecks %s after its single refresh without extending observations', async (reason) => {
  let refreshes = 0
  let authorityReads = 0
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(evaluatedAt))
      const initial = reconciliationResultAt(utcInstantFromEpochMillis(Date.parse(evaluatedAt) - 25_000))
      const refreshed = reconciliationResultAt(
        utcInstantFromEpochMillis(
          Date.parse(evaluatedAt) + (reason === 'future' ? 1_000 : reason === 'old-observations' ? -20_000 : -19_000),
        ),
      )
      const result =
        reason === 'missing'
          ? { ...refreshed, riskContext: { ...refreshed.riskContext, authority: null, authorityObservedAt: null } }
          : refreshed
      const originalAuthority = refreshed.riskContext.authority
      if (originalAuthority === null) throw new Error('fixture requires authority')
      const cache = yield* reconciliationForPreparation(
        initial,
        Effect.gen(function* () {
          refreshes += 1
          if (reason === 'commit-latency') yield* TestClock.adjust(1_000)
          return result
        }),
        Effect.gen(function* () {
          authorityReads += 1
          if (authorityReads === 2 && reason === 'authority-latency') yield* TestClock.adjust(1_000)
          return authorityReads === 2
            ? {
                ...originalAuthority,
                generationHash: reason === 'generation' ? 'f'.repeat(64) : originalAuthority.generationHash,
                version: reason === 'version' ? originalAuthority.version + 1 : originalAuthority.version,
              }
            : originalAuthority
        }),
        30_000,
      )
      expect(yield* cache.readForPricing(fixtureProtocol.maximumQuoteAgeMs)).toEqual({
        reconciliation: result,
        freshUntil: undefined,
      })
      expect(refreshes).toBe(1)
      expect(authorityReads).toBe(2)
    }).pipe(Effect.provide(TestClock.layer())),
  )
})

test.each(['complete', 'missing', 'planned', 'planned-risk', 'conflicting'] as const)(
  'prepares %s durable intents without replaying completed commits',
  async (kind) => {
    const fixture = await executionLifecycleFixture()
    const records = new Map<string, StoredIntent>()
    for (const [index, intent] of fixture.intents.entries()) {
      const decision = fixture.document.deltaRisk[index]?.evaluation.decision
      if (decision === undefined) throw new Error('missing fixture risk decision')
      if (kind === 'missing') continue
      records.set(intent.intentId, {
        intent: {
          ...intent,
          state: kind === 'planned' || kind === 'planned-risk' ? IntentState.Planned : IntentState.Approved,
          ...(kind === 'planned' || kind === 'planned-risk' ? {} : { riskDecisionId: decision.decisionId }),
        },
        ...(kind === 'planned'
          ? {}
          : { decision: kind === 'conflicting' ? { ...decision, inputHash: 'f'.repeat(64) } : decision }),
        stateVersion: 2,
        updatedAt: evaluatedAt,
      })
    }
    let commits = 0
    const facts = reconciliationResultAt(evaluatedAt)
    const authority = facts.riskContext.authority
    if (authority === null) throw new Error('missing fixture authority')
    const run = prepareMutationIntent(
      fixture.input,
      fixture.preparation,
      fixture.policy,
      fixture.boundCycle,
      fixture.document,
      Effect.succeed(facts),
      true,
      false,
      {
        now: Effect.succeed(evaluatedAt),
        readFacts: () =>
          Effect.succeed({
            snapshot: {
              contentHash: fixture.document.bindings.snapshotContentHash,
              finalizedAt: fixture.document.bindings.snapshotFinalizedAt,
            },
            reconciliation: facts,
            authority,
            evaluatedAt,
          }),
        restrictAuthority: () => Effect.die(new Error('unexpected authority restriction')),
      },
    ).pipe(
      withFixtureIntentStore({
        ...noProtection,
        read: (id) => Effect.sync(() => Option.fromUndefinedOr(records.get(id))),
        commit: (intent, decision) =>
          Effect.sync(() => {
            commits += 1
            const record = {
              intent: { ...intent, state: IntentState.Approved, riskDecisionId: decision.decisionId },
              decision,
              stateVersion: 2,
              updatedAt: evaluatedAt,
            }
            records.set(intent.intentId, record)
            return { record, deduplicated: false }
          }),
      }),
      withFixtureMutationStore({
        latest: () => Effect.as(Effect.void, undefined),
      }),
    )
    if (kind === 'planned' || kind === 'planned-risk') {
      expect(await Effect.runPromise(run.pipe(Effect.result))).toMatchObject({
        _tag: 'Failure',
        failure: {
          failure: 'contract',
          message: 'durable planned execution intent violates atomic approval persistence',
        },
      })
      expect(commits).toBe(0)
      return
    }
    if (kind === 'conflicting') {
      expect(Exit.isFailure(await Effect.runPromiseExit(run))).toBe(true)
      expect(commits).toBe(0)
      return
    }
    expect(await Effect.runPromise(run)).toMatchObject({ _tag: 'Execute', action: 'SUBMIT' })
    expect(await Effect.runPromise(run)).toMatchObject({ _tag: 'Execute', action: 'SUBMIT' })
    expect(commits).toBe(kind === 'missing' ? fixture.intents.length : 0)
  },
)

const expiredEntryBrokerOrder = (
  fixture: Awaited<ReturnType<typeof executionLifecycleFixture>>,
  observedAt: string,
): RawBrokerOrder => {
  const intent = fixture.intent
  const request = Result.getOrThrow(orderRequestBody(intent))
  const parent: RawBrokerOrder = {
    accountId: intent.accountId,
    brokerOrderId: '11111111-1111-4111-8111-111111111111',
    clientOrderId: intent.clientOrderId,
    createdAt: intent.createdAt,
    assetId: 'expired-entry-asset',
    assetClass: AssetClass.UsEquity,
    symbol: intent.symbol,
    quantityAtoms: intent.quantityAtoms,
    filledQuantityAtoms: '0',
    orderClass:
      request.order_class === 'bracket'
        ? OrderClass.Bracket
        : request.order_class === 'oco'
          ? OrderClass.OneCancelsOther
          : OrderClass.Simple,
    orderType: request.type,
    side: request.side,
    timeInForce: request.time_in_force,
    limitPriceMicros: intent.limitPriceMicros,
    status: RawOrderStatus.New,
    extendedHours: request.extended_hours,
    observedAt,
  }
  const protection = intent.protection
  return protection?._tag !== 'Bracket'
    ? parent
    : {
        ...parent,
        legs: [
          {
            ...parent,
            brokerOrderId: 'protective-profit',
            parentBrokerOrderId: parent.brokerOrderId,
            clientOrderId: 'profit-child',
            side: RawOrderSide.Sell,
            status: RawOrderStatus.Held,
            limitPriceMicros: protection.profitLimitPriceMicros,
          },
          {
            ...parent,
            brokerOrderId: 'protective-stop',
            parentBrokerOrderId: parent.brokerOrderId,
            clientOrderId: 'stop-child',
            side: RawOrderSide.Sell,
            status: RawOrderStatus.Held,
            orderType: RawOrderType.StopLimit,
            stopPriceMicros: protection.stopPriceMicros,
            limitPriceMicros: protection.stopLimitPriceMicros,
          },
        ],
      }
}

test('expired entry containment verifies the isolated parent and preserves uncertainty, identity and freshness', async () => {
  const fixture = await executionLifecycleFixture()
  const expiry = fixture.risk.evaluation.decision.expiresAt
  const observedAt = utcInstantFromEpochMillis(Date.parse(expiry) + 1_000)
  const baseOrder = expiredEntryBrokerOrder(fixture, observedAt)
  const accepted: MutationEvent = acceptedSubmit(fixture.intent, baseOrder.brokerOrderId, fixture.document.createdAt)
  const forbidden = () => Effect.die('expired entry selection cannot read full history or mutate a broker')
  for (const scenario of [
    'exact',
    'partial',
    'active-protection',
    'filled-protection',
    'before-expiry',
    'terminal-intent',
    'foreign-account',
    'foreign-generation',
    'foreign-client',
    'changed-protection',
    'foreign-parent',
    'protective-sell',
    'child-parent',
    'stale-observation',
    'future-observation',
    'terminal-broker',
    'unknown-submit',
    'unknown-cancel',
  ] as const) {
    let reads = 0
    const now = scenario === 'before-expiry' ? utcInstantFromEpochMillis(Date.parse(expiry) - 1) : observedAt
    const { protection: _protection, ...unprotectedIntent } = fixture.intent
    const record: StoredIntent = {
      ...storedIntent(
        fixture.intent,
        scenario === 'terminal-intent' ? IntentState.Terminal : IntentState.Acknowledged,
        accepted.occurredAt,
        scenario === 'terminal-intent' ? TerminalOutcome.Filled : undefined,
      ),
      decision: fixture.risk.evaluation.decision,
      intent: {
        ...(scenario === 'changed-protection' ? unprotectedIntent : fixture.intent),
        state: scenario === 'terminal-intent' ? IntentState.Terminal : IntentState.Acknowledged,
        riskDecisionId: fixture.risk.evaluation.decision.decisionId,
        ...(scenario === 'terminal-intent' ? { terminalOutcome: TerminalOutcome.Filled } : {}),
        ...(scenario === 'foreign-account' ? { accountId: 'foreign-account' } : {}),
        ...(scenario === 'foreign-client' ? { clientOrderId: 'foreign-client' } : {}),
      },
    }
    const brokerAt =
      scenario === 'stale-observation'
        ? utcInstantFromEpochMillis(Date.parse(now) - fixture.policy.maxBrokerStateAgeMs)
        : scenario === 'future-observation'
          ? utcInstantFromEpochMillis(Date.parse(now) + 1)
          : now
    const order: RawBrokerOrder = {
      ...baseOrder,
      observedAt: brokerAt,
      ...(scenario === 'foreign-parent' ? { brokerOrderId: 'another-parent' } : {}),
      ...(scenario === 'protective-sell' ? { side: RawOrderSide.Sell } : {}),
      ...(scenario === 'child-parent' ? { parentBrokerOrderId: 'another-parent' } : {}),
      ...(scenario === 'partial' ? { status: RawOrderStatus.PartiallyFilled, filledQuantityAtoms: '1000000000' } : {}),
      ...(scenario === 'active-protection' || scenario === 'filled-protection'
        ? {
            legs: (baseOrder.legs ?? []).map((leg) => ({
              ...leg,
              status: scenario === 'active-protection' ? RawOrderStatus.New : RawOrderStatus.PartiallyFilled,
              filledQuantityAtoms: scenario === 'filled-protection' ? '1000000000' : '0',
            })),
          }
        : {}),
      ...(scenario === 'terminal-broker'
        ? { status: RawOrderStatus.Filled, filledQuantityAtoms: fixture.intent.quantityAtoms }
        : {}),
    }
    const latest =
      scenario === 'unknown-submit' ? { ...accepted, eventType: MutationEventType.SubmitUnknown } : accepted
    const cancel =
      scenario === 'unknown-cancel'
        ? {
            ...accepted,
            operation: MutationOperation.Cancel,
            eventType: MutationEventType.CancelUnknown,
          }
        : undefined
    const outcome = await Effect.runPromise(
      atTestTime(Date.parse(now), () =>
        prepareExpiredEntryCancellation(
          scenario === 'foreign-generation'
            ? { ...fixture.input, authorityGenerationHash: 'f'.repeat(64) }
            : fixture.input,
          fixture.boundCycle,
          fixture.document,
          now,
          fixture.policy.maxBrokerStateAgeMs,
          2,
        ).pipe(Effect.result),
      ).pipe(
        withFixtureIntentStore({
          read: () => Effect.succeed(Option.some(record)),
        }),
        withFixtureMutationStore({
          latest: (_id, operation) => Effect.succeed(operation === MutationOperation.Submit ? latest : cancel),
        }),
        Effect.provideService(BrokerRead, {
          ...decisionBrokerRead(forbidden),
          orderByClientId: (clientOrderId) =>
            Effect.sync(() => {
              reads += 1
              expect(clientOrderId).toBe(fixture.intent.clientOrderId)
              return {
                value: order,
                evidence: {
                  requestId: 'isolated-parent',
                  status: 200,
                  contentHash: '4'.repeat(64),
                  observedAt: brokerAt,
                },
              }
            }),
        }),
        Effect.provide(TestClock.layer()),
      ),
    )
    if (['foreign-account', 'foreign-client', 'changed-protection'].includes(scenario)) {
      expect(Result.isFailure(outcome)).toBe(true)
    } else {
      expect(Result.isSuccess(outcome)).toBe(true)
      const expected =
        scenario === 'before-expiry' ||
        scenario === 'terminal-intent' ||
        scenario === 'foreign-generation' ||
        scenario === 'partial' ||
        scenario === 'active-protection' ||
        scenario === 'filled-protection' ||
        scenario === 'stale-observation' ||
        scenario === 'future-observation' ||
        scenario === 'terminal-broker'
          ? undefined
          : scenario === 'exact'
            ? ({
                _tag: 'Execute',
                intentId: fixture.intent.intentId,
                observedAt: now,
                action: 'CANCEL',
                cancellationAdmission: {
                  accountId: fixture.intent.accountId,
                  authorityGenerationHash: fixture.input.authorityGenerationHash,
                  authorityVersion: 2,
                  intentId: fixture.intent.intentId,
                  clientOrderId: fixture.intent.clientOrderId,
                  brokerOrderId: baseOrder.brokerOrderId,
                  observedAt: brokerAt,
                  validUntil: utcInstantFromEpochMillis(Date.parse(brokerAt) + fixture.policy.maxBrokerStateAgeMs),
                },
              } as const)
            : ({
                _tag: 'Execute',
                intentId: fixture.intent.intentId,
                observedAt: now,
                action: scenario === 'unknown-cancel' ? 'RECOVER_CANCEL' : 'RECOVER_SUBMIT',
              } as const)
      expect(Result.getOrThrow(outcome)).toEqual(expected)
    }
    if (
      scenario === 'before-expiry' ||
      scenario === 'terminal-intent' ||
      scenario === 'foreign-generation' ||
      scenario === 'unknown-submit' ||
      scenario === 'unknown-cancel'
    )
      expect(reads).toBe(0)
    expect(fixture.risk.evaluation.decision.expiresAt).toBe(expiry)
    expect(baseOrder.legs?.map((leg) => leg.brokerOrderId)).toEqual(['protective-profit', 'protective-stop'])
  }
})

test.each([
  'clear',
  'restricted',
  'uncertain',
  'partial-observed',
  'protection-active',
  'superseded-generation',
  'changed-policy',
  'lookup-unavailable',
  'racing-fill',
  'racing-partial',
] as const)(
  'expired entry cancellation precedes failing full-history reconciliation and remains idempotent: %s',
  async (scenario) => {
    const fixture = await executionLifecycleFixture()
    const services = makeExactReconciliationServices(Authority.Execution)
    const baseAuthority = reconciliationResultAt(evaluatedAt).riskContext.authority
    if (baseAuthority === null) throw new Error('Expected bound PAPER authority')
    const expiredAt = utcInstantFromEpochMillis(Date.parse(fixture.risk.evaluation.decision.expiresAt) + 1_000)
    const input =
      scenario === 'superseded-generation'
        ? { ...fixture.input, authorityGenerationHash: 'f'.repeat(64) }
        : fixture.input
    const policy =
      scenario === 'changed-policy'
        ? { ...fixture.policy, maxBrokerStateAgeMs: fixture.policy.maxBrokerStateAgeMs + 1 }
        : fixture.policy
    let authority =
      scenario === 'clear'
        ? baseAuthority
        : {
            ...baseAuthority,
            effective: Authority.Observe,
            kill: KillState.Active,
            reason: 'reconciliation pass incomplete',
            generationHash: input.authorityGenerationHash,
          }
    const baseParent = expiredEntryBrokerOrder(fixture, expiredAt)
    const requiresCompleteReconciliation =
      scenario === 'partial-observed' ||
      scenario === 'protection-active' ||
      scenario === 'superseded-generation' ||
      scenario === 'changed-policy' ||
      scenario === 'lookup-unavailable'
    const parent: RawBrokerOrder = {
      ...baseParent,
      ...(scenario === 'partial-observed'
        ? { status: RawOrderStatus.PartiallyFilled, filledQuantityAtoms: '1000000000' }
        : {}),
      ...(scenario === 'protection-active'
        ? { legs: (baseParent.legs ?? []).map((leg) => ({ ...leg, status: RawOrderStatus.New })) }
        : {}),
    }
    const recoveredTerminalOutcome = scenario === 'racing-fill' ? TerminalOutcome.Filled : TerminalOutcome.Canceled
    const accepted: MutationEvent = acceptedSubmit(fixture.intent, parent.brokerOrderId, fixture.document.createdAt)
    let latestCancel: MutationEvent | undefined
    let terminal = false
    let cancelCount = 0
    let recoveryCount = 0
    let parentReads = 0
    let fullHistoryReads = 0
    const forbidden = () =>
      Effect.die('containment cannot create a decision, submit, cancel protection or settle financial history')
    const store = {
      ...services.executionStore,
      readAuthorityState: Effect.sync(() => authority),
      restrictAuthority: () => Effect.void,
    }
    const program: ExecutionProgram = {
      ...sandboxExecutionProgram(),
      submit: forbidden,
      cancelProtectionOrder: forbidden,
      cancel: (id, _delayMs, admission) =>
        Effect.gen(function* () {
          expect(id).toBe(fixture.intent.intentId)
          expect(admission).toEqual({
            accountId: fixture.intent.accountId,
            authorityGenerationHash: input.authorityGenerationHash,
            authorityVersion: authority.version,
            intentId: fixture.intent.intentId,
            clientOrderId: fixture.intent.clientOrderId,
            brokerOrderId: parent.brokerOrderId,
            observedAt: expiredAt,
            validUntil: utcInstantFromEpochMillis(Date.parse(expiredAt) + fixture.policy.maxBrokerStateAgeMs),
          })
          cancelCount += 1
          latestCancel = {
            ...accepted,
            eventId: '3'.repeat(64),
            requestHash: Result.getOrThrow(cancellationIdentity(accepted)).requestHash,
            operation: MutationOperation.Cancel,
            eventType: scenario === 'uncertain' ? MutationEventType.CancelUnknown : MutationEventType.CancelAccepted,
            occurredAt: yield* currentUtcInstant,
          }
          return latestCancel
        }),
      recover: (id, operation) =>
        Effect.gen(function* () {
          expect([id, operation]).toEqual([fixture.intent.intentId, MutationOperation.Cancel])
          if (latestCancel === undefined) throw new Error('Missing cancellation evidence')
          recoveryCount += 1
          const recoveredAt = yield* currentUtcInstant
          const filledQuantityAtoms =
            scenario === 'racing-fill'
              ? fixture.intent.quantityAtoms
              : scenario === 'racing-partial'
                ? '1000000000'
                : '0'
          const recovered = decideRecoverySuccess(
            fixture.intent,
            MutationOperation.Cancel,
            latestCancel,
            {
              value: {
                ...parent,
                status: scenario === 'racing-fill' ? RawOrderStatus.Filled : RawOrderStatus.Canceled,
                filledQuantityAtoms,
                observedAt: recoveredAt,
                legs: (parent.legs ?? []).map((leg) => ({ ...leg, status: RawOrderStatus.Canceled })),
              },
              evidence: {
                requestId: 'confirmed-parent',
                status: 200,
                contentHash: '6'.repeat(64),
                observedAt: recoveredAt,
              },
            },
            accepted,
          )
          if (recovered._tag !== 'RecoveryFound') throw new Error('Expected exact terminal cancellation recovery')
          expect(recovered.terminalOutcome).toBe(recoveredTerminalOutcome)
          expect(parent.quantityAtoms).toBe(fixture.intent.quantityAtoms)
          terminal = true
          latestCancel = {
            ...latestCancel,
            eventId: '4'.repeat(64),
            sequence: 3,
            eventType: MutationEventType.RecoveryFound,
            occurredAt: yield* currentUtcInstant,
          }
          return latestCancel
        }),
    }
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(expiredAt))
        const capability = { _tag: 'CloseOnly' as const, executionProgram: program }
        const admittedAuthority = authority
        for (const held of [
          { ...authority, effective: Authority.Observe, kill: KillState.Active, reason: 'operator hold' },
          { ...authority, generationHash: 'e'.repeat(64) },
          { ...authority, maximum: Authority.Observe },
        ]) {
          authority = held
          expect(
            yield* executionCycleModule.recoverExpiredEntryBeforeReconciliation(
              input,
              fixture.boundCycle,
              policy,
              capability,
            ),
          ).toBeUndefined()
        }
        authority = admittedAuthority
        expect(
          yield* executionCycleModule.recoverExpiredEntryBeforeReconciliation(input, fixture.boundCycle, policy, {
            _tag: 'RecoveryOnly',
          }),
        ).toBeUndefined()
        expect([cancelCount, parentReads, recoveryCount]).toEqual([0, 0, 0])
        const driver = yield* fixtureRecoveryDriver(fixture, forbidden, {
          input,
          policy,
          capability: scenario === 'clear' ? { _tag: 'Mutation', executionProgram: program } : capability,
        })
        const first = yield* driver.advance
        if (requiresCompleteReconciliation) {
          expect(first.observation.result).toBe('FAILURE')
          const readsPerPass = scenario === 'superseded-generation' || scenario === 'changed-policy' ? 0 : 1
          expect([cancelCount, recoveryCount, parentReads, fullHistoryReads]).toEqual([0, 0, readsPerPass, 1])
          yield* TestClock.adjust(1_000)
          const second = yield* driver.advance
          expect(second.observation.result).toBe('FAILURE')
          // The ordinary broker snapshot cache retains the failed cut for its bounded cadence.
          expect([cancelCount, recoveryCount, parentReads, fullHistoryReads]).toEqual([0, 0, readsPerPass * 2, 1])
          expect(authority).toEqual(admittedAuthority)
          return
        }
        expect(first.observation.result).toBe(scenario === 'uncertain' ? 'FAILURE' : 'SUCCESS')
        expect([cancelCount, recoveryCount, parentReads, fullHistoryReads]).toEqual([1, 0, 1, 0])
        yield* TestClock.adjust(1_000)
        yield* driver.advance
        expect([cancelCount, recoveryCount]).toEqual([1, 1])
        yield* driver.advance
        expect([cancelCount, recoveryCount]).toEqual([1, 1])
        expect(fullHistoryReads).toBeGreaterThan(0)
        expect(authority).toEqual(admittedAuthority)
        expect(parent.legs?.map((leg) => leg.brokerOrderId)).toEqual(['protective-profit', 'protective-stop'])
      }).pipe(
        withFixtureCycleStore({
          readOldestUnfinished: () => Effect.succeed(Option.some(fixture.boundCycle)),
          readDecisionDocument: () => Effect.succeed(Option.some(fixture.document)),
        }),
        withFixtureIntentStore({
          read: () =>
            Effect.succeed(
              Option.some({
                ...storedIntent(
                  fixture.intent,
                  terminal ? IntentState.Terminal : IntentState.Acknowledged,
                  terminal ? expiredAt : accepted.occurredAt,
                  terminal ? recoveredTerminalOutcome : undefined,
                ),
                decision: fixture.risk.evaluation.decision,
                intent: {
                  ...fixture.intent,
                  state: terminal ? IntentState.Terminal : IntentState.Acknowledged,
                  riskDecisionId: fixture.risk.evaluation.decision.decisionId,
                  ...(terminal ? { terminalOutcome: recoveredTerminalOutcome } : {}),
                },
              }),
            ),
        }),
        withFixtureMutationStore({
          latest: (_id, operation) => Effect.succeed(operation === MutationOperation.Submit ? accepted : latestCancel),
        }),
        Effect.provideService(BrokerRead, {
          ...services.brokerRead,
          orders: () =>
            Effect.suspend(() => {
              fullHistoryReads += 1
              expect(terminal || requiresCompleteReconciliation).toBe(true)
              return Effect.fail(
                new BrokerReadError({
                  operation: 'orders',
                  kind: BrokerReadErrorKind.InvalidResponse,
                  retryable: false,
                  message: 'injected unrelated full-history failure',
                }),
              )
            }),
          orderByClientId: (id) =>
            Effect.gen(function* () {
              expect(id).toBe(fixture.intent.clientOrderId)
              parentReads += 1
              if (scenario === 'lookup-unavailable')
                return yield* new BrokerReadError({
                  operation: 'order-by-client-id',
                  kind: BrokerReadErrorKind.NotFound,
                  retryable: false,
                  message: 'isolated lookup unavailable while complete history remains independently readable',
                })
              return {
                value: parent,
                evidence: {
                  requestId: 'isolated-parent',
                  status: 200,
                  contentHash: '5'.repeat(64),
                  observedAt: expiredAt,
                },
              }
            }),
        }),
        withExecutionStores(store),
        Effect.provideService(WriterFence, services.writerFence),
        Effect.provideService(CandidateObservationStore, { record: forbidden, latestJevWindowEnd: forbidden }),
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )
  },
)

test.each(
  [MutationOperation.Submit, MutationOperation.Cancel].flatMap((operation) =>
    (['unavailable', 'not-found', 'backoff', 'no-progress', 'invalid-request', 'store-failure'] as const).map(
      (scenario) => [operation, scenario] as const,
    ),
  ),
)('optional expired-entry recovery preserves ordinary due reconciliation: %s %s', async (operation, scenario) => {
  const fixture = await executionLifecycleFixture()
  const services = makeExactReconciliationServices(Authority.Execution)
  const expiredAt = utcInstantFromEpochMillis(Date.parse(fixture.risk.evaluation.decision.expiresAt) + 1_000)
  const authority = reconciliationResultAt(expiredAt, 1, 0, [], [], Authority.Observe).riskContext.authority
  if (authority === null) throw new Error('Expected bound PAPER authority')
  const restrictedAuthority = { ...authority, reason: 'reconciliation pass incomplete' }
  const forbidden = () => Effect.die('lookup recovery cannot submit, cancel, settle or acquire new authority')
  const parent = {
    ...expiredEntryBrokerOrder(fixture, expiredAt),
    ...(operation === MutationOperation.Submit && scenario === 'no-progress'
      ? { parentBrokerOrderId: 'outer-parent' }
      : {}),
  }
  const accepted: MutationEvent = acceptedSubmit(
    fixture.intent,
    parent.brokerOrderId,
    utcInstantFromEpochMillis(Date.parse(expiredAt) - 1_000),
  )
  let latest: MutationEvent = {
    ...accepted,
    operation,
    eventType:
      scenario === 'no-progress'
        ? MutationEventType.RecoveryFound
        : operation === MutationOperation.Submit
          ? MutationEventType.SubmitUnknown
          : MutationEventType.CancelUnknown,
    requestHash:
      scenario === 'invalid-request'
        ? '0'.repeat(64)
        : operation === MutationOperation.Cancel
          ? Result.getOrThrow(cancellationIdentity(accepted)).requestHash
          : accepted.requestHash,
    occurredAt: scenario === 'backoff' ? expiredAt : accepted.occurredAt,
    responseStatus: 200,
    responseContentHash: '5'.repeat(64),
  }
  const record: StoredIntent = {
    ...storedIntent(
      { ...fixture.intent, riskDecisionId: fixture.risk.evaluation.decision.decisionId },
      operation === MutationOperation.Submit && scenario !== 'no-progress'
        ? IntentState.Unknown
        : IntentState.Acknowledged,
      latest.occurredAt,
    ),
    decision: fixture.risk.evaluation.decision,
  }
  let lookups = 0
  let journalWrites = 0
  let reconciliations = 0
  let ordinaryAdvances = 0
  const reads = { account: 0, orders: 0, fills: 0 }
  const intentStore: IntentStoreService = intentStoreFixture({
    read: () => Effect.succeed(Option.some(record)),
  })
  const persist = (eventType: MutationEventType, occurredAt: string) =>
    Effect.sync(() => {
      journalWrites += 1
      latest = {
        ...latest,
        eventId: Result.getOrThrow(canonicalHashV1Result({ operation, eventType, journalWrites, occurredAt })),
        sequence: latest.sequence + 1,
        eventType,
        occurredAt,
      }
      return latest
    })
  const mutationStore: MutationStoreShape = mutationStoreFixture({
    latest: (_id, requested) =>
      Effect.sync(() =>
        requested === operation ? latest : requested === MutationOperation.Submit ? accepted : undefined,
      ),
    recoveryNotFound: (_id, _operation, _requestHash, evidence) =>
      persist(MutationEventType.RecoveryNotFound, evidence.observedAt),
    recoveryUnknown: (_id, _operation, _requestHash, occurredAt) =>
      scenario === 'store-failure'
        ? Effect.fail(
            new MutationStoreError({
              operation: 'record-recovery',
              failure: 'query',
              message: 'injected recovery persistence failure',
            }),
          )
        : persist(MutationEventType.RecoveryUnknown, occurredAt),
  })
  const brokerRead: BrokerReadShape = {
    ...services.brokerRead,
    account: Effect.suspend(() => {
      reads.account += 1
      return services.brokerRead.account
    }),
    orders: (query) =>
      Effect.suspend(() => {
        reads.orders += 1
        return services.brokerRead.orders(query)
      }),
    fillActivities: (query) =>
      Effect.suspend(() => {
        reads.fills += 1
        return services.brokerRead.fillActivities(query)
      }),
    orderByClientId: (id) =>
      Effect.gen(function* () {
        expect(id).toBe(fixture.intent.clientOrderId)
        lookups += 1
        const observedAt = yield* currentUtcInstant
        if (scenario === 'no-progress')
          return {
            value: { ...parent, observedAt },
            evidence: { requestId: 'unchanged-parent', status: 200, contentHash: '5'.repeat(64), observedAt },
          }
        return yield* new BrokerReadError({
          operation: 'order-by-client-id',
          kind: scenario === 'not-found' ? BrokerReadErrorKind.NotFound : BrokerReadErrorKind.Timeout,
          retryable: scenario !== 'not-found',
          requestId: 'unavailable-parent',
          status: scenario === 'not-found' ? 404 : 503,
          contentHash: '6'.repeat(64),
          observedAt,
          message: 'isolated lookup unavailable while complete broker history remains readable',
        })
      }),
  }
  const executionStore = {
    ...services.executionStore,
    readAuthorityState: Effect.succeed(restrictedAuthority),
    restrictAuthority: () => Effect.void,
    reconcile: ((_, snapshot) =>
      snapshot.pipe(
        Effect.flatMap((snapshot) =>
          currentUtcInstant.pipe(
            Effect.map((observedAt) => {
              reconciliations += 1
              const facts = reconciliationResultAt(observedAt, 1, 0, [], [], Authority.Observe)
              return {
                snapshot,
                persisted: {
                  reentryFills: snapshot.fills,
                  equityFees: [],
                  reconciliation: facts.report.reconciliation,
                  metrics: facts.report.metrics,
                  accountingHash: facts.brokerState.accountingHash,
                  riskContext: {
                    ...facts.riskContext,
                    authority: restrictedAuthority,
                    authorityObservedAt: observedAt,
                  },
                },
              }
            }),
          ),
        ),
      )) satisfies ReconciliationStoreShape['reconcile'],
  }
  const program: ExecutionProgram = {
    ...sandboxExecutionProgram(),
    submit: forbidden,
    cancel: forbidden,
    cancelProtectionOrder: forbidden,
    recover: (id, requested) =>
      recoverMutation(id, requested).pipe(
        Effect.provideService(IntentStore, intentStore),
        Effect.provideService(MutationStore, mutationStore),
        Effect.provideService(BrokerRead, brokerRead),
      ),
  }
  const advance = spyOn(executionCycleModule, 'runRecoveryFirstCyclePass').mockImplementation(() =>
    Effect.sync(() => {
      ordinaryAdvances += 1
      expect(reconciliations).toBeGreaterThan(0)
      expect(record.intent.state).not.toBe(IntentState.Terminal)
      return {
        outcome: 'RECOVERED' as const,
        action: 'WAITING' as const,
        observedAt: expiredAt,
        cycle: fixture.boundCycle,
        waitReason: 'MUTATION_RECOVERY_BACKOFF' as const,
      }
    }),
  )
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(expiredAt))
        const driver = yield* fixtureRecoveryDriver(fixture, forbidden, {
          capability: { _tag: 'CloseOnly', executionProgram: program },
        })
        for (let pass = 0; pass < 3; pass += 1) {
          if (pass > 0) yield* TestClock.adjust(fixture.input.reconciliationIntervalMs)
          const previousReads = { ...reads }
          const result = yield* driver.advance
          if (scenario === 'invalid-request' || scenario === 'store-failure') {
            expect(result.observation).toMatchObject({
              result: 'FAILURE',
              operation: 'recover-cycle',
              failure: 'operational',
              message: `lookup-only execution ${operation.toLowerCase()} recovery failed`,
            })
            expect([reconciliations, ordinaryAdvances, journalWrites]).toEqual([0, 0, 0])
            expect(reads).toEqual({ account: 0, orders: 0, fills: 0 })
            expect(lookups).toBe(scenario === 'store-failure' ? 1 : 0)
            return
          }
          expect(result.observation.result).toBe('SUCCESS')
          expect([reconciliations, ordinaryAdvances]).toEqual([pass + 1, pass + 1])
          expect(reads.account).toBeGreaterThan(previousReads.account)
          expect(reads.orders).toBeGreaterThan(previousReads.orders)
          expect(reads.fills).toBeGreaterThan(previousReads.fills)
          if (scenario === 'no-progress' || (scenario === 'backoff' && pass === 0)) {
            expect(journalWrites).toBe(0)
            if (scenario === 'backoff') expect(lookups).toBe(0)
          } else {
            expect(journalWrites).toBe(pass + (scenario === 'backoff' ? 0 : 1))
            expect(latest.eventType).toBe(
              scenario === 'not-found' ? MutationEventType.RecoveryNotFound : MutationEventType.RecoveryUnknown,
            )
          }
          expect(record.intent.state).not.toBe(IntentState.Terminal)
          expect(latest.intentId).toBe(fixture.intent.intentId)
          expect(latest.operation).toBe(operation)
        }
      }).pipe(
        withFixtureCycleStore({
          readOldestUnfinished: () => Effect.succeed(Option.some(fixture.boundCycle)),
          readDecisionDocument: () => Effect.succeed(Option.some(fixture.document)),
        }),
        Effect.provideService(IntentStore, intentStore),
        Effect.provideService(MutationStore, mutationStore),
        Effect.provideService(BrokerRead, brokerRead),
        withExecutionStores(executionStore),
        Effect.provideService(WriterFence, services.writerFence),
        Effect.provideService(CandidateObservationStore, { record: forbidden, latestJevWindowEnd: forbidden }),
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )
  } finally {
    advance.mockRestore()
  }
})
