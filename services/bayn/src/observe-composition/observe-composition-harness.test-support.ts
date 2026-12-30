import { atTestTime } from '../effect-test-support'
import { longEntryBrokerReads } from '../testing/entry-broker-reads.test-support'
import {
  intentStoreFixture,
  mutationStoreFixture,
  noProtection,
  planFixtureIntents,
} from '../testing/execution-stores.test-support'
import { DecisionConstruction } from '../decision-construction'
import {
  constructExecutionDecision as buildExecutionDecision,
  constructObserveShadowDecision as buildObserveShadowDecision,
} from '../shadow-decision'
import type { StrategyRuntime } from '../strategy'
import { strictParseOptions } from '../schemas'
import { withProviderSessions } from '../testing/market-calendar-fixture'
import { CandidateObservationStore } from './candidate-observation'
import { streamingFixtureFromRaw, fixtureStreamingReference } from '../testing/streaming-market-fixture'
import { Clock, Duration, Effect, Option, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { fixtureProtocol, fixtureRuntime } from '../testing/runtime-fixtures'
import { JevBatchStore } from '../jev/batch-evaluation'
import { JevEvaluationStore } from '../jev/evaluation'
import { JevClient } from '../jev/client'
import { EntryInferenceJournal } from '../jev/entry-inference'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { JevPositionStore } from '../jev/portfolio'
import { nativeJevBatchResult } from '../jev/native.test-support'
import { makeJevDefinition } from '../jev/decision'
import { makeRecoveryFirstCycleDriver } from './recovery-driver'
import {
  AccountStatus as BrokerAccountStatus,
  BrokerRead,
  type Account as BrokerAccount,
  type BrokerReadShape,
  type MarketCalendarObservation,
  type ReadEvidence,
  type ReadResult,
} from '../broker/alpaca/model'
import { BrokerReadError, BrokerReadErrorKind } from '../broker/alpaca/failures'
import { readStableBrokerSnapshot } from '../reconciliation/broker-history'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import { orderRequestBody } from '../broker/alpaca-mutations/decisions'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import { CycleState, AutonomousCycleSchema } from '../cycle/model'
import {
  makeCycleDraft,
  makeCycleExecutionPolicyFromModel,
  makeCycleIdentity,
  makeExecutionCalendarObservation,
  makeIntradayCycleWindow,
} from '../cycle/construction'
import { makeStrategyProtocolHash } from '../contracts.test-support'
import type { ReconciliationWriteResult } from '../db/reconciliation'
import {
  BrokerEventStore,
  AuthorityGenerationStore,
  AuthorityRestrictionStore,
  FillAccountingStore,
  ReconciliationStore,
  ValuationStore,
  type BrokerEventStoreShape,
  type AuthorityGenerationStoreShape,
  type AuthorityRestrictionStoreShape,
  type FillAccountingStoreShape,
  type ReconciliationStoreShape,
  type ValuationStoreShape,
} from '../db/execution-store/contract'
import { BrokerAccess, makeExecutionAuthority, grantedCapitalAuthority } from '../execution/authority'
import { IntentStore, type IntentStoreService, type StoredIntent } from '../execution/intents/domain'
import { MutationEventType, MutationStore, type MutationEvent } from '../execution/mutations/model'
import type { ExecutionProgram } from '../execution/runtime-program'
import { WriterFence, type WriterFenceService } from '../execution/writer-fence'
import { canonicalHashV1Result } from '../hash'
import type { IntradayMarketDataService, IntradaySnapshotRequest } from '../market-data/intraday/model'
import { constructStreamingSnapshot } from '../market-data/streaming/snapshot'
import { makeJevMarketTestSnapshot as makeIntradayMomentumTestSnapshot } from '../testing/jev-market-fixture'
import { buildMutationShadowCycleDecision } from './decision-builder'
import { prepareNextMutationIntent } from './execution-cycle'
import {
  makeMutationAutonomousCycleStartup as makeMutationAutonomousCycleStartupProduction,
  makeObserveAutonomousCycleStartup as makeObserveAutonomousCycleStartupProduction,
  prepareObserveStartup,
} from './startup'
import type { MutationAutonomousCycleInput, RecoveryFirstCycleDriver, RecoveryFirstRuntime } from './model'
import {
  AccountStatus,
  Authority,
  IntentState,
  KillState,
  ReconciliationStatus,
  TerminalOutcome,
  type AccountSnapshot,
  type Intent,
  type Order,
  type Position,
  type Reconciliation,
} from '../execution/contracts'
import type { ReconciliationPassResult } from '../reconciler'
import { reconciledStateHash } from '../reconciliation/broker-model'
import type { Policy } from '../risk'
import { utcInstantFromEpochMillis } from '../time'

export const signalDate = '2026-09-03'
export const executionDate = '2026-09-04'
export const accountId = 'paper-account-1'
export const decodeFixtureCycle = Schema.decodeUnknownSync(AutonomousCycleSchema, strictParseOptions)

export const generationHash = 'a'.repeat(64)
export const accountingHash = 'b'.repeat(64)
export const reconciledAt = '2026-09-04T16:44:59.000Z'
export const evaluatedAt = '2026-09-04T16:45:02.000Z'

export const unusedAuthority = Effect.die(new Error('fixture must not read or change authority'))
export const unusedAuthorityStore: AuthorityGenerationStoreShape = {
  ensureAuthorityGeneration: () => unusedAuthority,
  readOrInitializeObserveAuthority: () => unusedAuthority,
  readAuthorityState: unusedAuthority,
  readResearchAuthorityGeneration: () => unusedAuthority,
  readAuthorityGenerationLineage: () => unusedAuthority,
}

export type ExecutionStores = BrokerEventStoreShape &
  FillAccountingStoreShape &
  ValuationStoreShape &
  ReconciliationStoreShape &
  AuthorityGenerationStoreShape &
  AuthorityRestrictionStoreShape

export const withExecutionStores =
  (store: ExecutionStores, authority: AuthorityRestrictionStoreShape = store) =>
  <A, E, R>(program: Effect.Effect<A, E, R>) =>
    program.pipe(
      Effect.provideService(BrokerEventStore, store),
      Effect.provideService(FillAccountingStore, store),
      Effect.provideService(ValuationStore, store),
      Effect.provideService(ReconciliationStore, store),
      Effect.provideService(AuthorityGenerationStore, store),
      Effect.provideService(AuthorityRestrictionStore, authority),
    )

const forbiddenReconciliation = () => Effect.die(new Error('This test must not reconcile through the execution stores'))
export const unusedExecutionStores: ExecutionStores = {
  ...unusedAuthorityStore,
  completeHistory: forbiddenReconciliation,
  ingest: forbiddenReconciliation,
  ingestPositions: forbiddenReconciliation,
  accountMany: forbiddenReconciliation,
  value: forbiddenReconciliation,
  hasAccountBaseline: forbiddenReconciliation,
  retainCashReporting: forbiddenReconciliation,
  bindings: forbiddenReconciliation,
  reconcile: forbiddenReconciliation,
  restrictAuthority: () => Effect.die(new Error('Unexpected authority restriction')),
}

export const withEmptyCandidateObservations = Effect.provideService(CandidateObservationStore, {
  record: () => Effect.void,
  latestJevWindowEnd: () => Effect.succeed(Option.none()),
})

export type JevTestServices =
  | JevBatchStore
  | JevEvaluationStore
  | JevClient
  | JevPositionStore
  | EntryInferenceJournal
  | DecisionConstruction

export const provideJevTestServices = <A, E, R>(program: Effect.Effect<A, E, R>) => {
  const unexpected = Effect.die('Composition fixture uses already committed Jev entry evidence')
  return program.pipe(
    Effect.provideService(DecisionConstruction, {
      observe: buildObserveShadowDecision,
      execution: buildExecutionDecision,
    }),
    Effect.provideService(JevBatchStore, {
      read: () => unexpected,
      pending: () => Effect.succeed([]),
      begin: ({ plan }) =>
        Clock.currentTimeMillis.pipe(
          Effect.map((now) => ({
            plan,
            dispatches: [],
            result: nativeJevBatchResult(plan, utcInstantFromEpochMillis(now), (symbol) => symbol === 'NVDA'),
          })),
        ),
      complete: () => unexpected,
      finish: () => unexpected,
    }),
    Effect.provideService(JevEvaluationStore, {
      read: () => unexpected,
      recordAll: () => unexpected,
      abandon: () => unexpected,
    }),
    Effect.provideService(JevClient, { evaluate: () => unexpected }),

    Effect.provideService(EntryInferenceJournal, {
      recordVisualClaims: () => unexpected,
      recordTransitions: () => unexpected,
    }),
    Effect.provideService(JevPositionStore, {
      read: () => unexpected,
    }),
  )
}

export type RecoveryFirstCycleDriverOwner = (
  driver: RecoveryFirstCycleDriver,
) => Effect.Effect<void, never, RecoveryFirstRuntime>

export const ownRecoveryFirstCycleInTestProcess: RecoveryFirstCycleDriverOwner = (driver) => {
  const run = (): ReturnType<RecoveryFirstCycleDriverOwner> =>
    Effect.suspend(() =>
      driver.advance.pipe(
        Effect.flatMap((advance) => Effect.sleep(Duration.millis(advance.nextDelayMs ?? driver.nextDelayMs))),
        Effect.catch((restrictionError) => Effect.die(restrictionError)),
        Effect.andThen(run()),
      ),
    )
  return run()
}

export const makeObserveAutonomousCycleStartup =
  (
    input: Parameters<typeof makeObserveAutonomousCycleStartupProduction>[0],
    owner: RecoveryFirstCycleDriverOwner = ownRecoveryFirstCycleInTestProcess,
  ) =>
  (startup: Parameters<ReturnType<typeof makeObserveAutonomousCycleStartupProduction>>[0]) =>
    makeObserveAutonomousCycleStartupProduction(input)(startup).pipe(
      Effect.map((driver) => driver.pipe(Effect.flatMap(owner))),
    )

export const makeMutationAutonomousCycleStartup =
  (input: MutationAutonomousCycleInput, owner: RecoveryFirstCycleDriverOwner = ownRecoveryFirstCycleInTestProcess) =>
  (startup: Parameters<ReturnType<typeof makeMutationAutonomousCycleStartupProduction>>[0]) =>
    makeMutationAutonomousCycleStartupProduction(
      input,
      'Mutation',
      buildMutationShadowCycleDecision,
    )(startup).pipe(Effect.map((driver) => driver.pipe(Effect.flatMap(owner))))

export const calendarMaterial = withProviderSessions({
  schemaVersion: 'bayn.alpaca-market-calendar-observation.v2' as const,
  source: 'alpaca-v2-calendar' as const,
  requestedRange: { start: signalDate, end: '2026-10-03' },
  timeZone: 'UTC' as const,
  sessions: [
    {
      date: signalDate,
      openAt: '2026-09-03T13:30:00.000Z',
      closeAt: '2026-09-03T20:00:00.000Z',
    },
    {
      date: executionDate,
      openAt: '2026-09-04T14:00:00.000Z',
      closeAt: '2026-09-04T20:30:00.000Z',
    },
  ],
} as const)

export const calendar: MarketCalendarObservation = {
  ...calendarMaterial,
  normalizedResponseHash: Result.getOrThrow(canonicalHashV1Result(calendarMaterial)),
}

export const currentIntradayProtocol = fixtureProtocol
export const currentIntradayDefinition = makeJevDefinition(currentIntradayProtocol)
export const currentIntradayRuntime = fixtureRuntime

export const executionPolicy = Result.getOrThrow(
  makeCycleExecutionPolicyFromModel(currentIntradayProtocol.executionModel),
)
export const executionCalendar = Result.getOrThrow(
  makeExecutionCalendarObservation({
    schemaVersion: calendar.schemaVersion,
    source: calendar.source,
    ...calendar.sessions[1],
  }),
)
export const identity = Result.getOrThrow(
  makeCycleIdentity({
    schemaVersion: 'bayn.autonomous-cycle-identity.v4',
    entryAttemptOrdinal: 1,
    strategyName: currentIntradayDefinition.name,
    qualificationRunId: generationHash,
    strategyProtocolHash: makeStrategyProtocolHash(currentIntradayRuntime.provenance.strategy),
    accountId,
    executionSessionDate: executionDate,
    executionCalendarSchemaVersion: executionCalendar.executionCalendarSchemaVersion,
    executionCalendarSource: executionCalendar.executionCalendarSource,
    executionCalendarHash: executionCalendar.executionCalendarHash,
    executionPolicy,
  }),
)
export const window = Result.getOrThrow(makeIntradayCycleWindow(executionCalendar, executionPolicy))
export const draft = Result.getOrThrow(makeCycleDraft(identity, window))
export const cycle = decodeFixtureCycle({
  ...draft,
  state: CycleState.Active,
  bindings: {},
  stateVersion: 3,
  createdAt: new Date(Date.parse(evaluatedAt) - 1000).toISOString(),
  updatedAt: new Date(Date.parse(evaluatedAt) - 1000).toISOString(),
})

export const account: AccountSnapshot = {
  schemaVersion: 'bayn.paper-account-snapshot.v2',
  cryptoFeeTier: null,
  accountId,
  status: AccountStatus.Active,
  currency: 'USD',
  cashMicros: '1000000000',
  equityMicros: '1000000000',
  buyingPowerMicros: '1000000000',
  observedAt: reconciledAt,
}

export const heldPosition = (overrides: Partial<Position> = {}): Position => ({
  schemaVersion: 'bayn.position.v2',
  accountId,
  symbol: 'NVDA',
  quantityAtoms: '1000000000',
  averageEntryPriceMicros: '100000000',
  costBasisMicros: '100000000',
  marketPriceMicros: '100000000',
  marketValueMicros: '100000000',
  unrealizedPnlMicros: '0',
  observedAt: reconciledAt,
  ...overrides,
})

export const acceptedSubmit = (
  intent: Intent,
  brokerOrderId: string,
  occurredAt: string,
  overrides: Pick<Partial<MutationEvent>, 'sequence' | 'eventId' | 'mutationId'> = {},
): MutationEvent => ({
  schemaVersion: 'bayn.paper-mutation-event.v1',
  eventId: '1'.repeat(64),
  mutationId: '2'.repeat(64),
  intentId: intent.intentId,
  sequence: 2,
  operation: MutationOperation.Submit,
  eventType: MutationEventType.SubmitAccepted,
  requestHash: Result.getOrThrow(canonicalHashV1Result(Result.getOrThrow(orderRequestBody(intent)))),
  consistencyDelayMs: 1_000,
  brokerOrderId,
  occurredAt,
  ...overrides,
})

export const reconciliation = (
  positions: readonly Position[] = [],
  orders: readonly Order[] = [],
  brokerAccount: AccountSnapshot = account,
): Reconciliation => {
  const stateHash = Result.getOrThrow(
    reconciledStateHash({
      account: brokerAccount,
      positions,
      positionsObservedAt: reconciledAt,
      orders,
      ordersObservedAt: reconciledAt,
      accountingHash,
    }),
  )
  const material = {
    schemaVersion: 'bayn.paper-reconciliation.v1' as const,
    accountId,
    expectedHash: stateHash,
    observedHash: stateHash,
    status: ReconciliationStatus.Exact,
    discrepancies: [],
    reconciledAt,
  }
  const reconciliationId = Result.getOrThrow(
    canonicalHashV1Result({
      schemaVersion: 'bayn.paper-reconciliation-id.v1',
      material,
    }),
  )
  return {
    ...material,
    reconciliationId,
    contentHash: Result.getOrThrow(canonicalHashV1Result({ ...material, reconciliationId })),
  }
}

export const reconciliationResult = (
  authorityGenerationHash = generationHash,
  maximum: Authority = Authority.Observe,
  positions: readonly Position[] = [],
  orders: readonly Order[] = [],
  brokerAccount: AccountSnapshot = account,
): ReconciliationPassResult => {
  const exact = reconciliation(positions, orders, brokerAccount)
  return {
    report: {
      reconciliation: exact,
      metrics: {
        brokerPollAgeMs: 0,
        oldestUnknownMutationAgeMs: 0,
        cashDifferenceMicros: '0',
        positionDifferenceMicros: '0',
        equityDifferenceMicros: '0',
        accountingExact: true,
        discrepancyCount: 0,
      },
    },
    brokerState: {
      account: brokerAccount,
      positions,
      positionsObservedAt: reconciledAt,
      orders,
      ordersObservedAt: reconciledAt,
      accountingHash,
      reconciliation: exact,
      unknownOrderCount: 0,
    },
    riskContext: {
      tradingDate: executionDate,
      authority: {
        schemaVersion: 'bayn.paper-authority.v1',
        generationHash: authorityGenerationHash,
        maximum,
        effective: maximum,
        kill: KillState.Clear,
        version: 1,
        updatedAt: window.submissionOpenAt,
      },
      authorityObservedAt: reconciledAt,
      unknownMutationCount: 0,
      dailyTradedNotionalMicros: '0',
      dayStartEquityMicros: brokerAccount.equityMicros,
      peakEquityMicros: brokerAccount.equityMicros,
    },
  }
}

export const calendarRead =
  (
    queries: unknown[],
  ): ((query: {
    readonly start: string
    readonly end: string
  }) => Effect.Effect<ReadResult<MarketCalendarObservation>>) =>
  (query) =>
    Effect.sync(() => {
      queries.push(query)
      return {
        value: calendar,
        evidence: {
          requestId: 'calendar-request',
          status: 200,
          contentHash: 'f'.repeat(64),
          observedAt: reconciledAt,
        },
      }
    })

export const decisionBrokerRead = (marketCalendar: BrokerReadShape['marketCalendar']): BrokerReadShape => {
  const unused = Effect.die(new Error('decision building must not use unrelated broker reads'))
  return {
    ...longEntryBrokerReads(account, evaluatedAt),
    positions: unused,
    orders: () => unused,
    orderById: () => unused,
    orderByClientId: () => unused,
    feeActivities: () => unused,
    fillActivities: () => unused,
    marketCalendar,
  }
}

export const provideDecisionServices = <A, E>(
  program: Effect.Effect<A, E, BrokerRead | CandidateObservationStore | JevTestServices>,
  marketCalendar: BrokerReadShape['marketCalendar'],
): Effect.Effect<A, E> =>
  program.pipe(
    Effect.provideService(BrokerRead, decisionBrokerRead(marketCalendar)),
    withEmptyCandidateObservations,
    provideJevTestServices,
  )

export const makeExactReconciliationServices = (maximum: Authority = Authority.Observe) => {
  const exact = reconciliationResult(generationHash, maximum)
  const authority = exact.riskContext.authority
  if (authority === null) throw new Error('exact reconciliation fixture requires durable authority')
  const evidence = (identity: string): ReadEvidence => ({
    requestId: `exact-reconciliation-${identity}`,
    status: 200,
    contentHash: Result.getOrThrow(canonicalHashV1Result({ identity })),
    observedAt: reconciledAt,
  })
  const brokerAccount: BrokerAccount = {
    cryptoStatus: null,
    cryptoFeeTier: null,
    cashReportingQuantumMicros: '1' as const,
    nonMarginableBuyingPowerMicros: null,

    id: accountId,
    status: BrokerAccountStatus.Active,
    currency: 'USD',
    cashMicros: account.cashMicros,
    equityMicros: account.equityMicros,
    lastEquityMicros: account.equityMicros,
    buyingPowerMicros: account.buyingPowerMicros,
    accountBlocked: false,
    tradingBlocked: false,
    tradeSuspendedByUser: false,
    observedAt: reconciledAt,
  }
  const unusedRead = Effect.die(new Error('exact reconciliation used an unrelated broker capability'))
  const brokerRead: BrokerReadShape = {
    ...longEntryBrokerReads(account, reconciledAt),
    account: Effect.succeed({ value: brokerAccount, evidence: evidence('account') }),
    positions: Effect.succeed({ value: [], evidence: evidence('positions') }),
    orders: () => Effect.succeed({ value: [], evidence: evidence('orders') }),
    orderById: () => unusedRead,
    orderByClientId: () => unusedRead,
    feeActivities: () => Effect.succeed({ value: { items: [] }, evidence: evidence('fees') }),
    fillActivities: () => Effect.succeed({ value: { items: [] }, evidence: evidence('fills') }),
    marketCalendar: () => unusedRead,
  }
  const persisted: ReconciliationWriteResult = {
    equityFees: [],
    reentryFills: [],
    reconciliation: exact.report.reconciliation,
    metrics: exact.report.metrics,
    accountingHash: exact.brokerState.accountingHash,
    riskContext: exact.riskContext,
  }
  const unusedAccounting = Effect.die(new Error('empty exact reconciliation must not account a fill'))
  const executionStore = {
    ...unusedAuthorityStore,
    completeHistory: () => Effect.succeed(new Set()),
    ingest: () => Effect.succeed({ eventId: '1'.repeat(64), sourceSequence: '1', deduplicated: false }),
    ingestPositions: () => Effect.succeed({ snapshotId: '2'.repeat(64), eventIds: [], deduplicated: false }),
    accountMany: () => unusedAccounting,

    value: () =>
      Effect.succeed({
        schemaVersion: 'bayn.paper-valuation.v1' as const,
        valuationId: '3'.repeat(64),
        accountId,
        sourceHash: '4'.repeat(64),
        cashMicros: account.cashMicros,
        longMarketValueMicros: '0',
        shortMarketValueMicros: '0',
        equityMicros: account.equityMicros,
        asOf: reconciledAt,
      }),
    hasAccountBaseline: () => Effect.succeed(true),
    retainCashReporting: () => Effect.void,
    bindings: () => Effect.succeed([]),
    reconcile: (_, snapshot) => snapshot.pipe(Effect.map((snapshot) => ({ snapshot, persisted }))),
    ensureAuthorityGeneration: () => Effect.succeed(authority),
    readAuthorityState: Effect.succeed(authority),
    restrictAuthority: () => Effect.die(new Error('exact reconciliation unexpectedly restricted authority')),
  } satisfies ExecutionStores
  const writerFence: WriterFenceService = {
    check: Effect.void,
    transaction: (effect) => effect,
  }
  return { brokerRead, executionStore, writerFence }
}

export const reconciliationProjectionFixture = (
  fresh: BrokerReadShape,
  isCurrent: Effect.Effect<boolean, BrokerReadError> = Effect.succeed(true),
): BrokerReadShape => ({
  ...fresh,
  projection: {
    fresh,
    invalidate: Effect.void,
    withMutation: (effect) => effect,
    submissionSnapshot: () => Effect.die('A source wait cannot submit'),
    reconciliationSnapshot: readStableBrokerSnapshot(fresh, Effect.succeed(reconciledAt)).pipe(
      Effect.catchTag('ReconciliationError', (cause) => Effect.die(cause)),
      Effect.map((snapshot) => ({
        snapshot,
        cut: { generation: 1, snapshotHash: '1'.repeat(64) },
        complete: Effect.void,
      })),
    ),
    isReconciliationCurrent: () => isCurrent,
  },
})

export const sandboxExecutionProgram = (
  authorityGenerationHash = generationHash,
  strategy = currentIntradayRuntime.provenance.strategy,
): ExecutionProgram => {
  const brokerIdentity = Result.getOrThrow(
    makeBrokerIdentity({
      schemaVersion: 'bayn.broker-identity.v2',
      provider: BrokerProvider.Alpaca,
      environment: BrokerEnvironment.Sandbox,
      accountId,
    }),
  )
  const authority = Result.getOrThrow(
    makeExecutionAuthority({
      brokerIdentity,
      brokerAccess: BrokerAccess.Mutation,
      capitalAuthority: grantedCapitalAuthority(authorityGenerationHash),
      strategy,
      observedAt: evaluatedAt,
    }),
  ) as ExecutionProgram['authority']
  const unused = Effect.die(new Error('execution program operation must not run during startup validation'))
  return {
    _tag: 'ExecutionProgram',
    schemaVersion: 'bayn.execution-program.v1',
    authority,
    recordReconciliation: () => Effect.void,
    invalidateBrokerState: Effect.void,
    dryRunSubmit: () => unused,
    submit: () => unused,
    submitProtectionClose: () => unused,
    cancel: () => unused,
    cancelProtectionOrder: () => unused,
    recover: () => unused,
  }
}

export const lifecycleCuts = new Map<string, ReturnType<typeof streamingFixtureFromRaw>['cut']>()
export const lifecycleMarketData = (snapshotRequests: IntradaySnapshotRequest[]): IntradayMarketDataService => ({
  check: Effect.void,
  loadSnapshot: (query) =>
    Effect.sync(() => {
      snapshotRequests.push({ ...query, archiveWatermarks: [] })
      // Reuse the synthetic source bytes, not the consumer's verification or state.
      const key = JSON.stringify(query)
      const recorded = lifecycleCuts.get(key)
      if (recorded === undefined) {
        const { cut, snapshot } = streamingFixtureFromRaw(
          makeIntradayMomentumTestSnapshot(
            currentIntradayProtocol,
            { ...query, archiveWatermarks: [] },
            { NVDA: 0.02 },
            10,
          ),
          query,
        )
        lifecycleCuts.set(key, cut)
        return snapshot
      }
      return Result.getOrThrow(constructStreamingSnapshot(recorded, query))
    }),
  verifyReference: fixtureStreamingReference,
})

export const makeExecutionLifecycleFixture = async (
  transformPolicy: (policy: Policy) => Policy = (policy) => policy,
  strategy: StrategyRuntime = currentIntradayRuntime,
  compileDecision: typeof buildMutationShadowCycleDecision = buildMutationShadowCycleDecision,
) => {
  const selectedIdentity = Result.getOrThrow(
    makeCycleIdentity({
      schemaVersion: 'bayn.autonomous-cycle-identity.v4',
      entryAttemptOrdinal: 1,
      strategyName: strategy.definition.name,
      qualificationRunId: generationHash,
      strategyProtocolHash: makeStrategyProtocolHash(strategy.provenance.strategy),
      accountId,
      executionSessionDate: executionDate,
      executionCalendarSchemaVersion: executionCalendar.executionCalendarSchemaVersion,
      executionCalendarSource: executionCalendar.executionCalendarSource,
      executionCalendarHash: executionCalendar.executionCalendarHash,
      executionPolicy,
    }),
  )
  const selectedCycle = { ...cycle, identity: selectedIdentity }

  const snapshotRequests: IntradaySnapshotRequest[] = []
  const intradayMarketData = lifecycleMarketData(snapshotRequests)
  const input = {
    accountId,
    authorityGenerationHash: generationHash,
    reconciliationIntervalMs: 30_000,
    reconciliationPassTimeoutMs: 30_000,
    strategy,
    intradayMarketData,
    executionProgram: sandboxExecutionProgram(),
  } as const
  const preparation = Result.getOrThrow(prepareObserveStartup(input))
  const policy = transformPolicy(
    await Effect.runPromise(Effect.fromResult(strategyExecutionRiskPolicy(accountId, strategy))),
  )
  const document = await Effect.runPromise(
    atTestTime(Date.parse(evaluatedAt), () =>
      compileDecision({
        authorityGenerationHash: generationHash,
        cycle: selectedCycle,
        executionModel: currentIntradayProtocol.executionModel,
        policy,
        reconcile: Effect.succeed(reconciliationResult(generationHash, Authority.Execution)),
        strategy,
        intradayMarketData,
      }),
    ).pipe((program) => provideDecisionServices(program, calendarRead([])), Effect.provide(TestClock.layer())),
  )
  const boundCycle = decodeFixtureCycle({
    ...selectedCycle,
    bindings: { snapshotId: document.bindings.snapshotId, decisionHash: document.contentHash },
    stateVersion: cycle.stateVersion + 1,
    updatedAt: document.createdAt,
  })
  const planned = await Effect.runPromise(
    planFixtureIntents(document, {
      schemaVersion: 'bayn.paper-authority.v1',
      generationHash,
      maximum: Authority.Execution,
      effective: Authority.Execution,
      kill: KillState.Clear,
      version: 1,
      updatedAt: document.createdAt,
    }),
  )
  const intents = planned.map(({ intent }) => intent)
  const intent = intents[0]
  const risk = document.deltaRisk[0]
  if (intent === undefined || risk === undefined) throw new Error('PAPER lifecycle fixture requires one planned intent')
  return { boundCycle, document, input, intent, intents, policy, preparation, risk, snapshotRequests }
}

let defaultLifecycleFixture: ReturnType<typeof makeExecutionLifecycleFixture> | undefined
export const executionLifecycleFixture = async (...args: Parameters<typeof makeExecutionLifecycleFixture>) => {
  if (args.length > 0) return makeExecutionLifecycleFixture(...args)
  const { input, ...state } = await (defaultLifecycleFixture ??= makeExecutionLifecycleFixture())
  // Each case owns the initial observations and the market service that records later requests.
  const copy = structuredClone(state)
  return {
    ...copy,
    input: {
      ...input,
      intradayMarketData: lifecycleMarketData(copy.snapshotRequests),
      executionProgram: sandboxExecutionProgram(),
    },
  }
}

export const fixtureRecoveryDriver = (
  fixture: Awaited<ReturnType<typeof executionLifecycleFixture>>,
  buildDecision: Parameters<typeof makeRecoveryFirstCycleDriver>[5],
  {
    input = fixture.input,
    startup = { cycleBindingId: fixture.boundCycle.identity.qualificationRunId, recordPass: () => Effect.void },
    policy = fixture.policy,
    capability = { _tag: 'Mutation', executionProgram: fixture.input.executionProgram },
  }: {
    input?: Parameters<typeof makeRecoveryFirstCycleDriver>[0]
    startup?: Parameters<typeof makeRecoveryFirstCycleDriver>[1]
    policy?: Policy
    capability?: Parameters<typeof makeRecoveryFirstCycleDriver>[4]
  } = {},
) =>
  Effect.fromResult(
    makeRecoveryFirstCycleDriver(
      input,
      startup,
      fixture.preparation,
      policy,
      capability,
      buildDecision,
      'mutation autonomous cycle loop',
    ),
  ).pipe(Effect.flatten)

export const reconciliationResultAt = (
  observedAt: string,
  unknownMutationCount = 0,
  unknownOrderCount = 0,
  positions: readonly Position[] = [],
  orders: readonly Order[] = [],
  effectiveAuthority: Authority = Authority.Execution,
): ReconciliationPassResult => {
  const result = reconciliationResult(generationHash, Authority.Execution, positions, orders)
  const authority = result.riskContext.authority
  if (authority === null) throw new Error('post-cutoff reconciliation fixture requires PAPER authority')
  const account = { ...result.brokerState.account, observedAt }
  const stateHash = Result.getOrThrow(
    reconciledStateHash({
      account,
      positions,
      positionsObservedAt: observedAt,
      orders,
      ordersObservedAt: observedAt,
      accountingHash,
    }),
  )
  const material = {
    ...result.report.reconciliation,
    expectedHash: stateHash,
    observedHash: stateHash,
    reconciledAt: observedAt,
  }
  const reconciliationId = Result.getOrThrow(
    canonicalHashV1Result({
      schemaVersion: 'bayn.paper-reconciliation-id.v1',
      material,
    }),
  )
  const exact = {
    ...material,
    reconciliationId,
    contentHash: Result.getOrThrow(canonicalHashV1Result({ ...material, reconciliationId })),
  }
  return {
    report: {
      ...result.report,
      reconciliation: exact,
    },
    brokerState: {
      ...result.brokerState,
      account,
      positionsObservedAt: observedAt,
      ordersObservedAt: observedAt,
      reconciliation: exact,
      unknownOrderCount,
    },
    riskContext: {
      tradingDate: result.riskContext.tradingDate,
      dailyTradedNotionalMicros: result.riskContext.dailyTradedNotionalMicros,
      dayStartEquityMicros: result.riskContext.dayStartEquityMicros,
      peakEquityMicros: result.riskContext.peakEquityMicros,
      authority: {
        ...authority,
        effective: effectiveAuthority,
        kill: effectiveAuthority === Authority.Execution ? KillState.Clear : KillState.Active,
      },
      authorityObservedAt: observedAt,
      unknownMutationCount,
    },
  }
}

export const storedIntent = (
  intent: Intent,
  state: IntentState,
  updatedAt: string,
  terminalOutcome?: TerminalOutcome,
): StoredIntent => ({
  intent: {
    ...intent,
    state,
    ...(terminalOutcome === undefined ? {} : { terminalOutcome }),
  },
  stateVersion: 2,
  updatedAt,
})

export const prepareStoredExecutionStep = async (
  fixture: Awaited<ReturnType<typeof executionLifecycleFixture>>,
  record: StoredIntent,
  latest: MutationEvent | undefined,
  observedAt: string,
  {
    unknownMutationCount = 0,
    onRestriction = () => undefined,
    input = fixture.input,
    latestCancel,
    allowSubmit = true,
    policy = fixture.policy,
    preparation = fixture.preparation,
    records = new Map([[record.intent.intentId, record]]),
    latestSubmits = new Map([[record.intent.intentId, latest]]),
    reconciledOrders = [],
    document = fixture.document,
    reconciledPositions = [],
    effectiveAuthority = Authority.Execution,
    drainOpenOrders = false,
  }: {
    unknownMutationCount?: number
    onRestriction?: (reason: string, updatedAt: string) => void
    input?: typeof fixture.input & {
      readonly mutationPhase?: 'ENTRY' | 'CLOSE'
      readonly executionCycleCloseSubmitCutoffAt?: string
      readonly executionCycleCloseExpiresAt?: string
    }
    latestCancel?: MutationEvent | undefined
    allowSubmit?: boolean
    policy?: Policy
    preparation?: typeof fixture.preparation
    records?: ReadonlyMap<string, StoredIntent>
    latestSubmits?: ReadonlyMap<string, MutationEvent | undefined>
    reconciledOrders?: readonly Order[]
    document?: typeof fixture.document
    reconciledPositions?: readonly Position[]
    effectiveAuthority?: Authority
    drainOpenOrders?: boolean
  } = {},
) => {
  const intentStore: IntentStoreService = intentStoreFixture({
    ...noProtection,
    commit: () => Effect.succeed({ record, deduplicated: true }),
    commitClosing: () => Effect.succeed({ record, deduplicated: true }),
    read: (intentId) => {
      const stored = records.get(intentId)
      return Effect.succeed(stored === undefined ? Option.none() : Option.some(stored))
    },
  })
  const mutationStore = mutationStoreFixture({
    latest: (intentId: string, operation: MutationOperation) =>
      Effect.succeed(operation === MutationOperation.Submit ? latestSubmits.get(intentId) : latestCancel),
  })
  const authorityRestrictionStore: AuthorityRestrictionStoreShape = {
    restrictAuthority: (reason, updatedAt) => Effect.sync(() => onRestriction(reason, updatedAt)),
  }
  const writerFence: WriterFenceService = {
    check: Effect.void,
    transaction: (effect) => effect,
  }
  return Effect.runPromise(
    atTestTime(Date.parse(observedAt), () =>
      prepareNextMutationIntent({
        input,
        preparation,
        policy,
        cycle: fixture.boundCycle,
        document,
        reconcile: Effect.succeed(
          reconciliationResultAt(
            observedAt,
            unknownMutationCount,
            0,
            reconciledPositions,
            reconciledOrders,
            effectiveAuthority,
          ),
        ),
        allowSubmit,
        drainOpenOrders,
      }),
    ).pipe(
      Effect.provideService(
        BrokerRead,
        decisionBrokerRead(() =>
          Effect.fail(
            new BrokerReadError({
              operation: 'market-calendar',
              kind: BrokerReadErrorKind.InvalidResponse,
              message: 'Alpaca market-calendar error response is invalid',
              status: 500,
              retryable: false,
            }),
          ),
        ),
      ),
      Effect.provideService(IntentStore, intentStore),
      Effect.provideService(MutationStore, mutationStore),
      withExecutionStores(unusedExecutionStores, authorityRestrictionStore),
      Effect.provideService(WriterFence, writerFence),
      withEmptyCandidateObservations,
      provideJevTestServices,
      Effect.provide(TestClock.layer()),
    ),
  )
}

export const withAdmissionDrawdown = (facts: ReconciliationPassResult, policy: Policy): ReconciliationPassResult => ({
  ...facts,
  riskContext: {
    ...facts.riskContext,
    peakEquityMicros: (
      BigInt(facts.brokerState.account.equityMicros) +
      BigInt(policy.maxDrawdownMicros) +
      1n
    ).toString(),
  },
})

export const withAdmissionTurnover = (facts: ReconciliationPassResult, policy: Policy): ReconciliationPassResult => {
  if (policy.maxDailyTradedNotionalMicros === null) throw new Error('Expected bounded fixture policy')
  return {
    ...facts,
    riskContext: { ...facts.riskContext, dailyTradedNotionalMicros: policy.maxDailyTradedNotionalMicros },
  }
}
