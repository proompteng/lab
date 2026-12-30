import { describe, expect, spyOn, test } from 'bun:test'
import { Effect, Fiber, Layer, Logger, Option, References, Result, Schema, Semaphore } from 'effect'
import { TestClock } from 'effect/testing'

import { BrokerReadError, BrokerReadErrorKind } from '../broker/alpaca/failures'
import {
  AccountStatus as BrokerAccountStatus,
  BrokerRead,
  type Account as BrokerAccount,
  type BrokerReadShape,
  type ReadEvidence,
} from '../broker/alpaca/model'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import { makeStrategyProtocolHashResult } from '../contracts'
import { makeCycleExecutionPolicyFromModel } from '../cycle/construction'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { TargetPlanStatus } from '../target-planner/index'
import { AutonomousCycleSchema, CycleState, type AutonomousCycle } from '../cycle/model'
import { RetainedAutonomousCyclePassObservationSchema } from '../cycle/runner/pass-observation'
import { currentEquityMarketProfile as market } from '../jev/markets'
import { CycleStore, type CycleStoreShape } from '../cycle/store/model'
import {
  AuthorityGenerationStore,
  AuthorityRestrictionStore,
  BrokerEventStore,
  FillAccountingStore,
  ReconciliationStore,
  ValuationStore,
} from '../db/execution-store/contract'
import type { ExecutionCycleClosure, ExecutionCycleClosureStoreShape } from '../db/execution-cycle-closure'
import { advanceExecutionOnce } from '../execution/advance'
import { BrokerAccess, grantedCapitalAuthority, makeExecutionAuthority } from '../execution/authority'
import { legacyRiskStateSchemaVersion } from '../execution/legacy-wire'
import { bindCycleExecutionSession } from '../execution-session'
import { regularEquitySessions } from '../market-hours'
import { defaultXenonIntradayCorePolicy } from '../strategy/xenon-intraday-core/policy'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { quantizeInstrumentPriceMicros } from '../broker/alpaca-price'
import {
  Authority,
  IntentState,
  KillState,
  OrderSide,
  OrderStatus,
  OrderType,
  ReconciliationStatus,
  TimeInForce,
  intentPlanSchemaVersion,
  type Order,
  type Position,
} from '../execution/contracts'
import {
  completeExecutionControllerTick,
  decodeExecutionAdvanceStepResult,
  decideExecutionControllerActivation,
  executionControllerSuccessorSchedule,
} from '../execution/controller'
import { ExecutionControllerOutcome } from '../execution/controller-status'
import { checkWakeEligibility, inspectWakeHint } from '../execution/controller-wake'
import { planExecutionIntent, type StoredIntent } from '../execution/intents/domain'
import { MutationEventType, type MutationEvent } from '../execution/mutations/model'
import { makeExecutionRiskPolicy } from '../execution/risk-policy'
import type { ExecutionProgram } from '../execution/runtime-program'
import { WriterFence, type WriterFenceService } from '../execution/writer-fence'
import { canonicalHashV1Result } from '../hash'
import { JevExitReason, jevMaximumHoldDueAt, jevMaximumHoldSchedule } from '../jev/exit'
import { candidateJevProtocolV52Document, candidateJevProtocolV59Document, decodeJevProtocol } from '../jev/protocol'
import { nativeJevFixture } from '../jev/native.test-support'
import {
  decodeJevPortfolio,
  JevPositionStore,
  JevPurpose,
  jevManagedExitPlan,
  type JevManagedPortfolio,
} from '../jev/portfolio'
import type { IntradayMarketDataService } from '../market-data/intraday/model'
import type { ReconciliationWriteResult } from '../db/reconciliation'
import type { ReconciliationPassResult } from '../reconciler'
import { strictParseOptions } from '../schemas'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { makeJevStrategyRuntime } from '../strategy'
import { fixtureRuntime } from '../testing/runtime-fixtures'
import { withFixtureIntentStore, withFixtureMutationStore } from '../testing/execution-stores.test-support'
import { longEntryBrokerReads } from '../testing/entry-broker-reads.test-support'
import { currentUtcInstant, utcInstantFromEpochMillis } from '../time'
import { CandidateObservationStore } from './candidate-observation'
import { DecisionConstruction } from '../decision-construction'
import { JevBatchStore } from '../jev/batch-evaluation'
import { JevClient } from '../jev/client'
import { EntryInferenceJournal } from '../jev/entry-inference'
import { JevEvaluationStore } from '../jev/evaluation'
import * as executionCycleModule from './execution-cycle'
import * as boundExecution from './execution-cycle/bound-execution'
import { earliestHeldResult, ensureExecutionCycleClosure, mergeEarliestHeldTiming } from './execution-cycle'
import type { ObserveAutonomousCycleInput, ObserveStartupPreparation } from './model'
import { advancePositionProtection } from './position-protection-interpreter'
import { makeRecoveryFirstCycleDriver, runRestateAdvanceWithinTimeout } from './recovery-driver'

type CapturedLog = {
  readonly level: string
  readonly message: string
  readonly annotations: Record<string, unknown>
}

const makeLogCapture = () => {
  const entries: CapturedLog[] = []
  const logger = Logger.make(({ fiber, logLevel, message }) => {
    entries.push({
      level: logLevel,
      message: String(message),
      annotations: { ...fiber.getRef(References.CurrentLogAnnotations) },
    })
  })
  return { entries, layer: Logger.layer([logger]) }
}

const baseNative = nativeJevFixture(JevPurpose.Manage, '2026-09-04T13:45:32.000Z')
const accountId = baseNative.draft.identity.accountId
const generationHash = baseNative.draft.identity.qualificationRunId
const sourceRevision = 'd'.repeat(40)
const planHash = 'b'.repeat(64)
const controllerKey = 'a'.repeat(64)
const entryFillAt = '2026-09-04T13:45:32.000Z'
const entrySymbol = 'AAPL'
const qtyAtoms = '5000000000'
const entryPriceMicros = '100000000'
const entryNotionalMicros = '500000000'

const baseProtocol = baseNative.protocol
const strategy = fixtureRuntime
const policy = Result.getOrThrow(makeExecutionRiskPolicy(accountId, baseProtocol.universe))
const authorityState = (observedAt: string, effective: Authority = Authority.Execution) => ({
  schemaVersion: 'bayn.paper-authority.v1' as const,
  generationHash,
  maximum: Authority.Execution,
  effective,
  kill: KillState.Clear,
  version: 1,
  updatedAt: observedAt,
})

const makePosition = (observedAt: string, symbol = entrySymbol, quantityAtoms = qtyAtoms): Position => ({
  schemaVersion: 'bayn.position.v2',
  accountId,
  symbol,
  quantityAtoms,
  averageEntryPriceMicros: entryPriceMicros,
  costBasisMicros: ((BigInt(quantityAtoms) * BigInt(entryPriceMicros)) / 1_000_000_000n).toString(),
  marketPriceMicros: entryPriceMicros,
  marketValueMicros: ((BigInt(quantityAtoms) * BigInt(entryPriceMicros)) / 1_000_000_000n).toString(),
  unrealizedPnlMicros: '0',
  observedAt,
})

const makeReconciliationAt = (
  observedAt: string,
  {
    positions = [makePosition(observedAt)],
    orders = [] as readonly Order[],
    status = ReconciliationStatus.Exact,
    accountingExact = true,
    unknownMutationCount = 0,
    unknownOrderCount = 0,
    effective = Authority.Execution,
  } = {},
): ReconciliationPassResult => {
  const native = nativeJevFixture(JevPurpose.Manage, observedAt)
  const account = {
    ...native.portfolio.brokerState.account,
    accountId,
    observedAt,
  }
  const accountingHash = 'e'.repeat(64)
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
  const reconciliation = {
    schemaVersion: 'bayn.paper-reconciliation.v1' as const,
    reconciliationId: Result.getOrThrow(canonicalHashV1Result({ observedAt, status, stateHash, positions, orders })),
    accountId,
    expectedHash: stateHash,
    observedHash: stateHash,
    contentHash: Result.getOrThrow(canonicalHashV1Result({ stateHash, status, observedAt })),
    status,
    discrepancies: [],
    reconciledAt: observedAt,
  }
  return {
    brokerState: {
      account,
      positions,
      positionsObservedAt: observedAt,
      orders,
      ordersObservedAt: observedAt,
      unknownOrderCount,
      reconciliation,
      accountingHash,
    },
    report: {
      reconciliation,
      metrics: {
        brokerPollAgeMs: 0,
        oldestUnknownMutationAgeMs: 0,
        cashDifferenceMicros: '0',
        positionDifferenceMicros: '0',
        equityDifferenceMicros: '0',
        accountingExact,
        discrepancyCount: 0,
      },
    },
    riskContext: {
      tradingDate: native.snapshot.manifest.sessionDate,
      authority: authorityState(observedAt, effective),
      authorityObservedAt: observedAt,
      unknownMutationCount,
      dailyTradedNotionalMicros: '0',
      dayStartEquityMicros: account.equityMicros,
      peakEquityMicros: account.equityMicros,
    },
  }
}

const makeTestProgram = (overrides: Partial<ExecutionProgram> = {}): ExecutionProgram => {
  const identity = Result.getOrThrow(
    makeBrokerIdentity({
      schemaVersion: 'bayn.broker-identity.v2',
      provider: BrokerProvider.Alpaca,
      environment: BrokerEnvironment.Sandbox,
      accountId,
    }),
  )
  const authority = Result.getOrThrow(
    makeExecutionAuthority({
      brokerIdentity: identity,
      brokerAccess: BrokerAccess.Mutation,
      capitalAuthority: grantedCapitalAuthority(generationHash),
      strategy: strategy.provenance.strategy,
      observedAt: entryFillAt,
    }),
  ) as ExecutionProgram['authority']
  return {
    _tag: 'ExecutionProgram',
    schemaVersion: 'bayn.execution-program.v1',
    authority,
    recordReconciliation: () => Effect.void,
    invalidateBrokerState: Effect.void,
    dryRunSubmit: () => Effect.die(new Error('unexpected dryRunSubmit')),
    submit: () => Effect.die(new Error('unexpected submit')),
    submitProtectionClose: () => Effect.die(new Error('unexpected submitProtectionClose')),
    cancelProtectionOrder: () => Effect.die(new Error('unexpected cancelProtectionOrder')),
    cancel: () => Effect.die(new Error('unexpected cancel')),
    recover: () => Effect.die(new Error('unexpected recover')),
    ...overrides,
  }
}

const makeUnusedJevServices = () => {
  const unused = () => Effect.die(new Error('unexpected Jev service call during timed exit'))
  return Layer.mergeAll(
    Layer.succeed(DecisionConstruction, { construct: unused } as never),
    Layer.succeed(JevBatchStore, { read: unused, reserve: unused, record: unused } as never),
    Layer.succeed(JevEvaluationStore, { read: unused, record: unused } as never),
    Layer.succeed(JevClient, { evaluate: unused } as never),
    Layer.succeed(EntryInferenceJournal, { read: unused, record: unused } as never),
    Layer.succeed(CandidateObservationStore, {
      record: unused,
      latestJevWindowEnd: () => Effect.succeed(Option.none()),
    } as never),
  )
}

const makeExecutionStores = (
  reconcileFn: (observedAt: string) => Effect.Effect<ReconciliationPassResult, BrokerReadError>,
  onRestrict: (reason: string) => void,
) => {
  const writerFence: WriterFenceService = {
    check: Effect.void,
    transaction: (effect) => effect,
  }
  const makeStores = (getObservedAt: () => string) =>
    Layer.mergeAll(
      Layer.succeed(BrokerEventStore, {
        completeHistory: () => Effect.succeed(new Set()),
        ingest: () => Effect.succeed({ eventId: '1'.repeat(64), sourceSequence: '1', deduplicated: false }),
        ingestPositions: () => Effect.succeed({ snapshotId: '2'.repeat(64), eventIds: [], deduplicated: false }),
      } as never),
      Layer.succeed(FillAccountingStore, {
        accountMany: () => Effect.die(new Error('unexpected fill accounting')),
      } as never),
      Layer.succeed(ValuationStore, {
        value: () => {
          const at = getObservedAt()
          return Effect.succeed({
            schemaVersion: 'bayn.paper-valuation.v1' as const,
            valuationId: '3'.repeat(64),
            accountId,
            sourceHash: '4'.repeat(64),
            cashMicros: '100000000000',
            longMarketValueMicros: '0',
            shortMarketValueMicros: '0',
            equityMicros: '100000000000',
            asOf: at,
          })
        },
        hasAccountBaseline: () => Effect.succeed(true),
        retainCashReporting: () => Effect.void,
      } as never),
      Layer.succeed(ReconciliationStore, {
        bindings: () => Effect.succeed([]),
        reconcile: (_accountId: string, snapshot: Effect.Effect<unknown, BrokerReadError>) =>
          Effect.gen(function* () {
            const snap = yield* snapshot
            const recon = yield* reconcileFn(getObservedAt())
            const persisted: ReconciliationWriteResult = {
              reentryFills: [],
              equityFees: [],
              reconciliation: recon.report.reconciliation,
              metrics: recon.report.metrics,
              accountingHash: recon.brokerState.accountingHash,
              riskContext: recon.riskContext,
            }
            return { snapshot: snap, persisted }
          }),
      } as never),
      Layer.succeed(AuthorityGenerationStore, {
        ensureAuthorityGeneration: () => Effect.succeed(authorityState(getObservedAt())),
        readAuthorityState: Effect.sync(() => authorityState(getObservedAt())),
      } as never),
      Layer.succeed(AuthorityRestrictionStore, {
        restrictAuthority: (reason: string) =>
          Effect.sync(() => {
            onRestrict(reason)
          }),
      } as never),
      Layer.succeed(WriterFence, writerFence),
    )
  return makeStores
}

const makeBrokerReadFor = (
  getObservedAt: () => string,
  accountEffect: (
    observedAt: string,
  ) => Effect.Effect<{ value: BrokerAccount; evidence: ReadEvidence }, BrokerReadError>,
): BrokerReadShape => {
  const native = nativeJevFixture(JevPurpose.Manage, entryFillAt)
  const ev = (id: string, at: string): ReadEvidence => ({
    requestId: `req-${id}`,
    status: 200,
    contentHash: Result.getOrThrow(canonicalHashV1Result({ id, at })),
    observedAt: at,
  })
  return {
    ...longEntryBrokerReads(native.portfolio.brokerState.account, entryFillAt),
    account: Effect.suspend(() => accountEffect(getObservedAt())),
    positions: Effect.suspend(() => Effect.succeed({ value: [] as never, evidence: ev('pos', getObservedAt()) })),
    orders: () => Effect.suspend(() => Effect.succeed({ value: [] as never, evidence: ev('ord', getObservedAt()) })),
    orderById: () => Effect.die(new Error('unexpected orderById')),
    orderByClientId: () => Effect.die(new Error('unexpected orderByClientId')),
    feeActivities: () =>
      Effect.suspend(() => Effect.succeed({ value: { items: [] }, evidence: ev('fee', getObservedAt()) })),
    fillActivities: () =>
      Effect.suspend(() => Effect.succeed({ value: { items: [] }, evidence: ev('fill', getObservedAt()) })),
    marketCalendar: () =>
      Effect.succeed({
        value: native.snapshot.manifest.calendar,
        evidence: ev('cal', getObservedAt()),
      }),
  }
}

const makeHeldFixture = (observedAt: string) => {
  const native = nativeJevFixture(JevPurpose.Manage, observedAt)
  if (native.portfolio.purpose !== JevPurpose.Manage) throw new Error('expected managed portfolio')
  const plan = Result.getOrThrow(jevManagedExitPlan(native.portfolio))
  const entryPrice = BigInt(entryPriceMicros)
  const entryFill = {
    schemaVersion: 'bayn.fill.v2' as const,
    accountId,
    fillId: 'entry-fill-1',
    brokerOrderId: 'entry-broker-1',
    clientOrderId: 'entry-client-1',
    intentId: '1'.repeat(64),
    symbol: entrySymbol,
    side: OrderSide.Buy,
    quantityAtoms: qtyAtoms,
    priceAtoms: (entryPrice * 1_000n).toString(),
    feeMicros: '0',
    occurredAt: entryFillAt,
  }
  const exitPolicy = native.portfolio.exitPolicy
  const entryDecisionHash = 'f'.repeat(64)
  const baseCycle = Schema.decodeUnknownSync(
    AutonomousCycleSchema,
    strictParseOptions,
  )({
    ...native.draft,
    state: CycleState.Active,
    bindings: { snapshotId: '2'.repeat(64), decisionHash: entryDecisionHash },
    stateVersion: 2,
    createdAt: entryFillAt,
    updatedAt: entryFillAt,
  })
  const entryIntent = Effect.runSync(
    planExecutionIntent(
      {
        schemaVersion: intentPlanSchemaVersion,
        strategyName: 'jev',
        cycleId: baseCycle.identity.cycleId,
        decisionHash: '3'.repeat(64),
        policyHash: Result.getOrThrow(canonicalHashV1Result(policy)),
        accountId,
        symbol: entrySymbol,
        side: OrderSide.Buy,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: qtyAtoms,
        limitPriceMicros: entryPriceMicros,
        notionalLimitMicros: entryNotionalMicros,
        protection: {
          _tag: 'Bracket',
          stopPriceMicros: plan.levels.stopPriceMicros,
          stopLimitPriceMicros: plan.levels.stopLimitPriceMicros,
          profitLimitPriceMicros: plan.levels.profitLimitPriceMicros,
        },
        createdAt: entryFillAt,
      },
      { authority: authorityState(entryFillAt) },
    ),
  )
  const protectionIntent = Effect.runSync(
    planExecutionIntent(
      {
        schemaVersion: intentPlanSchemaVersion,
        strategyName: 'jev',
        cycleId: baseCycle.identity.cycleId,
        decisionHash: '3'.repeat(64),
        policyHash: Result.getOrThrow(canonicalHashV1Result(policy)),
        accountId,
        symbol: entrySymbol,
        side: OrderSide.Sell,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: qtyAtoms,
        limitPriceMicros: plan.levels.profitLimitPriceMicros,
        notionalLimitMicros: (
          (BigInt(qtyAtoms) * BigInt(plan.levels.profitLimitPriceMicros)) /
          1_000_000_000n
        ).toString(),
        protection: {
          _tag: 'Oco',
          stopPriceMicros: plan.levels.stopPriceMicros,
          stopLimitPriceMicros: plan.levels.stopLimitPriceMicros,
          profitLimitPriceMicros: plan.levels.profitLimitPriceMicros,
          entryDecisionHash,
        },
        createdAt: entryFillAt,
      },
      { authority: authorityState(entryFillAt) },
    ),
  )
  const storedProtection: StoredIntent = {
    intent: { ...protectionIntent, state: IntentState.Acknowledged },
    stateVersion: 1,
    updatedAt: entryFillAt,
  }
  const storedEntry: StoredIntent = {
    intent: { ...entryIntent, state: IntentState.Terminal, terminalOutcome: 'FILLED' as never },
    stateVersion: 1,
    updatedAt: entryFillAt,
  }
  const entryOrder: Order = {
    schemaVersion: 'bayn.order.v3',
    accountId,
    brokerOrderId: entryFill.brokerOrderId,
    clientOrderId: entryIntent.clientOrderId,
    intentId: entryIntent.intentId,
    symbol: entrySymbol,
    side: OrderSide.Buy,
    orderType: OrderType.Limit,
    timeInForce: TimeInForce.Day,
    quantityAtoms: qtyAtoms,
    filledQuantityAtoms: qtyAtoms,
    limitPriceMicros: entryPriceMicros,
    status: OrderStatus.Filled,
    observedAt,
  }
  const stopOrder: Order = {
    schemaVersion: 'bayn.order.v3',
    accountId,
    brokerOrderId: 'stop-order-1',
    clientOrderId: protectionIntent.clientOrderId,
    intentId: protectionIntent.intentId,
    symbol: entrySymbol,
    side: OrderSide.Sell,
    orderType: OrderType.StopLimit,
    timeInForce: TimeInForce.Day,
    quantityAtoms: qtyAtoms,
    filledQuantityAtoms: '0',
    stopPriceMicros: plan.levels.stopPriceMicros,
    limitPriceMicros: plan.levels.stopLimitPriceMicros,
    status: OrderStatus.New,
    observedAt,
  }
  const targetOrder: Order = {
    schemaVersion: 'bayn.order.v3',
    accountId,
    brokerOrderId: 'target-order-1',
    clientOrderId: `${protectionIntent.clientOrderId}-tp`,
    intentId: protectionIntent.intentId,
    symbol: entrySymbol,
    side: OrderSide.Sell,
    orderType: OrderType.Limit,
    timeInForce: TimeInForce.Day,
    quantityAtoms: qtyAtoms,
    filledQuantityAtoms: '0',
    limitPriceMicros: plan.levels.profitLimitPriceMicros,
    status: OrderStatus.New,
    observedAt,
  }
  const makePortfolio = (
    recon: ReconciliationPassResult,
    opts: {
      readonly armed?: boolean
      readonly exitRequestedAt?: string | null
      readonly disposalQty?: string
    } = {},
  ): JevManagedPortfolio => {
    const armed = opts.armed ?? true
    return Result.getOrThrow(
      decodeJevPortfolio({
        purpose: JevPurpose.Manage,
        brokerState: recon.brokerState,
        entryDecisionHash,
        exitPolicy,
        protectionIntentIds: armed ? [protectionIntent.intentId] : [],
        exitRequestedAt: opts.exitRequestedAt ?? null,
        profitExitRequested: false,
        entryIntentIds: [entryIntent.intentId],
        entryFills: [{ ...entryFill, intentId: entryIntent.intentId, clientOrderId: entryIntent.clientOrderId }],
        entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
        protectionDisposals: {
          quantityAtoms: opts.disposalQty ?? '0',
          costBasisMicros: ((BigInt(opts.disposalQty ?? '0') * entryPrice) / 1_000_000_000n).toString(),
        },
      }),
    ) as JevManagedPortfolio
  }
  const submitEvent: MutationEvent = {
    schemaVersion: 'bayn.paper-mutation-event.v1',
    eventId: '6'.repeat(64),
    mutationId: '7'.repeat(64),
    intentId: protectionIntent.intentId,
    sequence: 2,
    operation: MutationOperation.Submit,
    eventType: MutationEventType.SubmitAccepted,
    requestHash: '8'.repeat(64),
    consistencyDelayMs: 1_000,
    brokerOrderId: stopOrder.brokerOrderId,
    occurredAt: entryFillAt,
  }
  const schedule = jevMaximumHoldSchedule(entryFillAt, plan, native.protocol)
  const maximumHoldDueAt = schedule.maximumHoldDueAt
  const maximumHoldExitAt =
    schedule.maximumHoldExitAt ?? jevMaximumHoldDueAt(entryFillAt, plan.levels.maximumHoldingMinutes)
  const document = {
    contentHash: entryDecisionHash,
    orderedIntentIds: [entryIntent.intentId],
    executionSession: { calendar: native.snapshot.manifest.calendar },
    strategyDecision: {
      schemaVersion: 'bayn.jev-entry-target.v7',
      exitPolicy,
    },
    deltaRisk: [
      {
        facts: {
          state: {
            ...makeReconciliationAt(entryFillAt).brokerState,
          },
        },
      },
    ],
  } as never
  return {
    native,
    plan,
    entryFill,
    exitPolicy,
    entryDecisionHash,
    baseCycle,
    entryIntent,
    protectionIntent,
    storedEntry,
    storedProtection,
    entryOrder,
    stopOrder,
    targetOrder,
    submitEvent,
    schedule,
    maximumHoldDueAt,
    maximumHoldExitAt,
    makePortfolio,
    document,
  }
}

const makeBrokerAccount = (observedAt: string): BrokerAccount => ({
  id: accountId,
  status: BrokerAccountStatus.Active,
  currency: 'USD',
  cashMicros: '100000000000',
  equityMicros: '100000000000',
  lastEquityMicros: '100000000000',
  buyingPowerMicros: '100000000000',
  accountBlocked: false,
  tradingBlocked: false,
  tradeSuspendedByUser: false,
  cryptoStatus: null,
  cryptoFeeTier: null,
  cashReportingQuantumMicros: '1' as const,
  nonMarginableBuyingPowerMicros: null,
  observedAt,
})

const makeDriverInput = (marketData: IntradayMarketDataService): ObserveAutonomousCycleInput => ({
  accountId,
  authorityGenerationHash: generationHash,
  reconciliationIntervalMs: 30_000,
  reconciliationPassTimeoutMs: 30_000,
  strategy,
  intradayMarketData: marketData,
})

const makePreparation = (): ObserveStartupPreparation => ({
  executionModel: baseProtocol.executionModel,
  executionPolicy: nativeJevFixture(JevPurpose.Manage, entryFillAt).draft.identity.executionPolicy as never,
  strategyProtocolHash: Result.getOrThrow(canonicalHashV1Result(strategy.provenance.strategy)),
})

const noMarketData: IntradayMarketDataService = {
  check: Effect.void,
  verifyReference: () => Effect.die(new Error('unexpected verifyReference')),
  loadSnapshot: () => Effect.die(new Error('unexpected loadSnapshot during timed exit window')),
}

const makeCycleStore = (cycles: () => readonly AutonomousCycle[]): CycleStoreShape => ({
  acquire: () => Effect.die(new Error('unexpected acquire')),
  read: () => Effect.die(new Error('unexpected read')),
  readAuthoritySlot: () => Effect.die(new Error('unexpected readAuthoritySlot')),
  readDecisionDocument: () => Effect.succeed(Option.some({ mode: 'OBSERVE' } as never)),
  readOldestUnfinished: () => Effect.sync(() => Option.fromUndefinedOr(cycles()[0])),
  readUnfinished: () => Effect.sync(() => cycles()),
  activate: () => Effect.die(new Error('unexpected activate')),
  bindDecision: () => Effect.die(new Error('unexpected bindDecision')),
  finish: () => Effect.die(new Error('unexpected finish')),
  block: () => Effect.die(new Error('unexpected block')),
})

const concurrentV59Fixture = (baseCycle: AutonomousCycle, digits: readonly string[], recordPass = Effect.void) => {
  const protocol = candidateJevProtocolV59Document
  const executionPolicy = Result.getOrThrow(makeCycleExecutionPolicyFromModel(protocol.executionModel))
  const cycles = digits.map((digit) => ({
    ...baseCycle,
    identity: { ...baseCycle.identity, executionPolicy, cycleId: digit.repeat(64) },
  }))
  const store: CycleStoreShape = {
    ...makeCycleStore(() => cycles),
    readDecisionDocument: () =>
      Effect.succeed(
        Option.some({
          mode: Authority.Execution,
          bindings: { policyHash: Result.getOrThrow(canonicalHashV1Result(policy)) },
        } as never),
      ),
  }
  const driver = Effect.fromResult(
    makeRecoveryFirstCycleDriver(
      { ...makeDriverInput(noMarketData), strategy: makeJevStrategyRuntime(protocol, strategy.provenance) },
      { cycleBindingId: generationHash, recordPass: () => recordPass },
      { ...makePreparation(), executionModel: protocol.executionModel, executionPolicy },
      policy,
      { _tag: 'Mutation', executionProgram: makeTestProgram() },
      () => Effect.die(new Error('unexpected buildDecision')),
      'mutation autonomous cycle loop',
    ),
  ).pipe(Effect.flatten)
  return { cycles, store, driver, protocol }
}

describe('Jev timed-exit outage recovery and signaling', () => {
  test('emits first missed-window signal once during 30s NO_ADMISSIBLE_CUT outage and recovers before deadline', async () => {
    const f = makeHeldFixture(entryFillAt)
    const exitWindowMs = Date.parse(f.maximumHoldExitAt)
    const dueMs = Date.parse(f.maximumHoldDueAt)
    expect(exitWindowMs).toBeLessThan(dueMs)
    const logs = makeLogCapture()
    const restrictions: string[] = []
    let unavailable = false
    let currentAt = utcInstantFromEpochMillis(exitWindowMs - 5_000)
    let passCalls = 0
    let cancels = 0

    const activated = Result.getOrThrow(
      decideExecutionControllerActivation(null, {
        schemaVersion: 'bayn.execution-controller-activation.v1',
        controllerKey,
        epoch: 1,
        firstSequence: 0,
        planHash,
        sourceRevision,
      }),
    ).state

    const passSpy = spyOn(executionCycleModule, 'runRecoveryFirstCyclePass').mockImplementation(() =>
      Effect.sync(() => {
        passCalls += 1
        if (passCalls === 1) {
          return {
            outcome: 'RECOVERED' as const,
            action: 'WAITING' as const,
            waitReason: 'JEV_POSITION_HELD' as const,
            observedAt: currentAt,
            cycle: f.baseCycle,
            maximumHoldDueAt: f.maximumHoldDueAt,
            ...(f.schedule.maximumHoldExitAt === undefined ? {} : { maximumHoldExitAt: f.schedule.maximumHoldExitAt }),
            maximumHoldEvaluatedAt: currentAt,
          }
        }
        cancels += 1
        return {
          _tag: 'PostMutationReconciliation' as const,
          cycle: f.baseCycle,
          delayMs: 1_000,
          observedAt: currentAt,
          protectionReleaseCycleId: f.baseCycle.identity.cycleId,
          protectionExitOrigin: {
            strategyProtocolHash: f.baseCycle.identity.strategyProtocolHash,
            entryDecisionHash: f.entryDecisionHash,
            entryId: f.entryIntent.intentId,
            parentId: f.entryOrder.brokerOrderId,
            brokerOrderId: f.targetOrder.brokerOrderId,
            symbol: f.entryOrder.symbol,
            reason: JevExitReason.MaximumHold,
            observedAt: currentAt,
            requestedAt: currentAt,
            acceptedAt: currentAt,
          },
          logContext: {
            cycleId: f.baseCycle.identity.cycleId,
            intentId: f.protectionIntent.intentId,
            mutationAction: 'CANCEL' as const,
            mutationPhase: 'CLOSE' as const,
          },
        }
      }),
    )

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(currentAt))
          const driver = yield* Effect.fromResult(
            makeRecoveryFirstCycleDriver(
              makeDriverInput(noMarketData),
              { cycleBindingId: generationHash, recordPass: () => Effect.void },
              makePreparation(),
              policy,
              { _tag: 'Mutation', executionProgram: makeTestProgram() },
              () => Effect.die(new Error('unexpected buildDecision')),
              'mutation autonomous cycle loop',
            ),
          ).pipe(Effect.flatten)

          // Pass 1: healthy hold 5s before execution window opens
          const initial = yield* driver.advance
          expect(initial.observation).toMatchObject({ result: 'SUCCESS', waitReason: 'JEV_POSITION_HELD' })
          expect(passCalls).toBe(1)

          // Advance into 30s execution window; repeatedly fail with NO_ADMISSIBLE_CUT
          unavailable = true
          let controllerState = activated
          for (let i = 0; i < 4; i += 1) {
            const nextMs = exitWindowMs + i * 5_000
            yield* TestClock.setTime(nextMs)
            currentAt = utcInstantFromEpochMillis(nextMs)
            const failed = yield* driver.advance
            expect(failed.observation).toMatchObject({
              result: 'FAILURE',
              operation: 'reconcile',
              brokerObservationFailure: 'NO_ADMISSIBLE_CUT',
            })
            expect(passCalls).toBe(1)

            // Controller preserves recovery schedule, suppresses MarketChanged(Data), admits BrokerObservation
            const schedule = Result.getOrThrow(
              executionControllerSuccessorSchedule(controllerState, {
                completedAt: currentAt,
                observation: failed.observation,
                outcome: {
                  _tag: ExecutionControllerOutcome.Blocked,
                  ...(failed.nextWakeAt === undefined ? {} : { nextWakeAt: failed.nextWakeAt }),
                },
              }),
            )
            controllerState = Result.getOrThrow(
              completeExecutionControllerTick(
                controllerState,
                {
                  schemaVersion: 'bayn.execution-controller-tick.v1',
                  epoch: 1,
                  sequence: controllerState.nextSequence,
                },
                {
                  completedAt: currentAt,
                  observation: failed.observation,
                  outcome: {
                    _tag: ExecutionControllerOutcome.Blocked,
                    receiptHash: '9'.repeat(64),
                    nextDelayMs: failed.nextDelayMs ?? 30_000,
                    ...(failed.nextWakeAt === undefined ? {} : { nextWakeAt: failed.nextWakeAt }),
                  },
                },
                sourceRevision,
              ),
            )
            expect(schedule.marketEligibleAt).toBe(controllerState.nextDueAt)
            const marketHint = inspectWakeHint(controllerState, true)
            expect(checkWakeEligibility(marketHint, controllerState, nextMs).matches('RetainOnly')).toBe(true)
            expect(inspectWakeHint(controllerState, false).matches('Schedule')).toBe(true)
          }

          // First fresh cut BEFORE the 45m hard deadline reconciles immediately (bypassing 30s idle cadence)
          unavailable = false
          const recoveryMs = exitWindowMs + 22_000
          expect(recoveryMs).toBeLessThan(dueMs)
          yield* TestClock.setTime(recoveryMs)
          currentAt = utcInstantFromEpochMillis(recoveryMs)
          const recovered = yield* driver.advance
          expect(recovered.observation).toMatchObject({
            result: 'SUCCESS',
            waitReason: 'POST_MUTATION_RECONCILIATION',
            protectionReleaseCycleId: f.baseCycle.identity.cycleId,
            protectionExitOrigin: { reason: JevExitReason.MaximumHold, requestedAt: currentAt, acceptedAt: currentAt },
          })
          expect(passCalls).toBe(2)
          expect(cancels).toBe(1)
          expect(restrictions).toEqual([])
        }).pipe(
          Effect.provideService(
            BrokerRead,
            makeBrokerReadFor(
              () => currentAt,
              (at) =>
                unavailable
                  ? Effect.fail(
                      new BrokerReadError({
                        operation: 'preflight',
                        kind: BrokerReadErrorKind.Timeout,
                        retryable: true,
                        observationFailure: 'NO_ADMISSIBLE_CUT',
                        message: 'synthetic missing cut during execution window',
                      }),
                    )
                  : Effect.succeed({
                      value: makeBrokerAccount(at),
                      evidence: { requestId: 'acct', status: 200, contentHash: '1'.repeat(64), observedAt: at },
                    }),
            ),
          ),
          Effect.provideService(
            CycleStore,
            makeCycleStore(() => [f.baseCycle]),
          ),
          Effect.provide(
            makeExecutionStores(
              (at) => Effect.succeed(makeReconciliationAt(at)),
              (reason) => restrictions.push(reason),
            )(() => currentAt),
          ),
          Effect.provide(makeUnusedJevServices()),
          withFixtureIntentStore({}),
          withFixtureMutationStore({}),
          Effect.provideService(JevPositionStore, {
            read: () => Effect.die(new Error('unexpected JevPositionStore.read')),
          }),
          Effect.provide(logs.layer),
          Effect.provide(TestClock.layer()),
        ),
      )
    } finally {
      passSpy.mockRestore()
    }

    const windowMisses = logs.entries.filter(
      (e) => e.message === 'Jev timed exit broker evidence missing in exit window',
    )
    const deadlineMisses = logs.entries.filter(
      (e) => e.message === 'Jev timed exit broker evidence missing at deadline',
    )
    const recoveries = logs.entries.filter((e) => e.message === 'Jev timed exit observation gap ended')
    expect(windowMisses).toHaveLength(1)
    expect(windowMisses[0]?.level).toBe('Warn')
    expect(windowMisses[0]?.annotations).toMatchObject({
      cycleId: f.baseCycle.identity.cycleId,
      maximumHoldExitAt: f.maximumHoldExitAt,
      maximumHoldDueAt: f.maximumHoldDueAt,
      fillTiming: 'UNVERIFIED',
      reason: 'NO_ADMISSIBLE_CUT',
      remainingBudgetMs: Date.parse(f.maximumHoldDueAt) - Date.parse(f.maximumHoldExitAt),
    })
    expect(deadlineMisses).toHaveLength(0)
    expect(recoveries).toHaveLength(1)
    expect(recoveries[0]?.annotations).toMatchObject({
      cycleId: f.baseCycle.identity.cycleId,
      recoveredAfterDeadline: false,
      deadlineOverrunMs: 0,
    })
  })

  test('reproduces 25 missed cuts across 30s window and recovers 315.728s after hard deadline', async () => {
    const f = makeHeldFixture(entryFillAt)
    const exitWindowMs = Date.parse(f.maximumHoldExitAt)
    const dueMs = Date.parse(f.maximumHoldDueAt)
    const lateMs = dueMs + 315_728
    const logs = makeLogCapture()
    const restrictions: string[] = []
    let unavailable = false
    let currentAt = utcInstantFromEpochMillis(exitWindowMs - 5_000)
    let passCalls = 0
    let cancels = 0

    const passSpy = spyOn(executionCycleModule, 'runRecoveryFirstCyclePass').mockImplementation(() =>
      Effect.sync(() => {
        passCalls += 1
        if (passCalls === 1) {
          return {
            outcome: 'RECOVERED' as const,
            action: 'WAITING' as const,
            waitReason: 'JEV_POSITION_HELD' as const,
            observedAt: currentAt,
            cycle: f.baseCycle,
            maximumHoldDueAt: f.maximumHoldDueAt,
            ...(f.schedule.maximumHoldExitAt === undefined ? {} : { maximumHoldExitAt: f.schedule.maximumHoldExitAt }),
            maximumHoldEvaluatedAt: currentAt,
          }
        }
        cancels += 1
        return {
          _tag: 'PostMutationReconciliation' as const,
          cycle: f.baseCycle,
          delayMs: 1_000,
          observedAt: currentAt,
          protectionReleaseCycleId: f.baseCycle.identity.cycleId,
          logContext: {
            cycleId: f.baseCycle.identity.cycleId,
            intentId: f.protectionIntent.intentId,
            mutationAction: 'CANCEL' as const,
            mutationPhase: 'CLOSE' as const,
          },
        }
      }),
    )

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(currentAt))
          const driver = yield* Effect.fromResult(
            makeRecoveryFirstCycleDriver(
              makeDriverInput(noMarketData),
              { cycleBindingId: generationHash, recordPass: () => Effect.void },
              makePreparation(),
              policy,
              { _tag: 'Mutation', executionProgram: makeTestProgram() },
              () => Effect.die(new Error('unexpected buildDecision')),
              'mutation autonomous cycle loop',
            ),
          ).pipe(Effect.flatten)

          yield* driver.advance
          unavailable = true

          // 25 failed cuts throughout the final 30s execution window (mirroring Tuesday NVDA)
          for (let i = 0; i < 25; i += 1) {
            const sampleMs = exitWindowMs + Math.floor((i * 30_000) / 25)
            yield* TestClock.setTime(sampleMs)
            currentAt = utcInstantFromEpochMillis(sampleMs)
            const failed = yield* driver.advance
            expect(failed.observation).toMatchObject({
              result: 'FAILURE',
              operation: 'reconcile',
              brokerObservationFailure: 'NO_ADMISSIBLE_CUT',
            })
          }

          // Cross hard deadline while still unavailable
          yield* TestClock.setTime(dueMs + 1_000)
          currentAt = utcInstantFromEpochMillis(dueMs + 1_000)
          yield* driver.advance
          yield* TestClock.setTime(dueMs + 60_000)
          currentAt = utcInstantFromEpochMillis(dueMs + 60_000)
          yield* driver.advance

          // First fresh cut 315.728s late
          unavailable = false
          yield* TestClock.setTime(lateMs)
          currentAt = utcInstantFromEpochMillis(lateMs)
          const recovered = yield* driver.advance
          expect(recovered.observation).toMatchObject({
            result: 'SUCCESS',
            waitReason: 'POST_MUTATION_RECONCILIATION',
          })
          expect(passCalls).toBe(2)
          expect(cancels).toBe(1)
          expect(restrictions).toEqual([])
        }).pipe(
          Effect.provideService(
            BrokerRead,
            makeBrokerReadFor(
              () => currentAt,
              (at) =>
                unavailable
                  ? Effect.fail(
                      new BrokerReadError({
                        operation: 'preflight',
                        kind: BrokerReadErrorKind.Timeout,
                        retryable: true,
                        observationFailure: 'NO_ADMISSIBLE_CUT',
                        message: 'no admissible cut',
                      }),
                    )
                  : Effect.succeed({
                      value: makeBrokerAccount(at),
                      evidence: { requestId: 'acct', status: 200, contentHash: '1'.repeat(64), observedAt: at },
                    }),
            ),
          ),
          Effect.provideService(
            CycleStore,
            makeCycleStore(() => [f.baseCycle]),
          ),
          Effect.provide(
            makeExecutionStores(
              (at) => Effect.succeed(makeReconciliationAt(at)),
              (reason) => restrictions.push(reason),
            )(() => currentAt),
          ),
          Effect.provide(makeUnusedJevServices()),
          withFixtureIntentStore({}),
          withFixtureMutationStore({}),
          Effect.provideService(JevPositionStore, {
            read: () => Effect.die(new Error('unexpected JevPositionStore.read')),
          }),
          Effect.provide(logs.layer),
          Effect.provide(TestClock.layer()),
        ),
      )
    } finally {
      passSpy.mockRestore()
    }

    const windowMisses = logs.entries.filter(
      (e) => e.message === 'Jev timed exit broker evidence missing in exit window',
    )
    const deadlineMisses = logs.entries.filter(
      (e) => e.message === 'Jev timed exit broker evidence missing at deadline',
    )
    const recoveries = logs.entries.filter((e) => e.message === 'Jev timed exit observation gap ended')
    expect(windowMisses).toHaveLength(1)
    expect(deadlineMisses).toHaveLength(1)
    expect(deadlineMisses[0]?.level).toBe('Error')
    expect(deadlineMisses[0]?.annotations).toMatchObject({
      cycleId: f.baseCycle.identity.cycleId,
      reason: 'NO_ADMISSIBLE_CUT',
      fillTiming: 'UNVERIFIED',
      deadlineOverrunMs: 1_000,
    })
    expect(recoveries).toHaveLength(1)
    expect(recoveries[0]?.annotations).toMatchObject({
      recoveredAfterDeadline: true,
      deadlineOverrunMs: 315_728,
    })
  })

  test.each([
    { label: 'inner per-read timeout', reconciliationPassTimeoutMs: 500, outerTimeoutMs: 500 },
    { label: 'outer advance interruption', reconciliationPassTimeoutMs: 2_000, outerTimeoutMs: 500 },
  ])(
    'bound-cycle reconciliation timeout ($label) at maximumHoldExitAt stays retryable without restricting authority',
    async ({ reconciliationPassTimeoutMs, outerTimeoutMs }) => {
      const f = makeHeldFixture(entryFillAt)
      const exitWindowMs = Date.parse(f.maximumHoldExitAt)
      const logs = makeLogCapture()
      const restrictions: string[] = []
      let mode: 'healthy' | 'stall' = 'healthy'
      let currentAt = utcInstantFromEpochMillis(exitWindowMs - 2_000)
      let passCalls = 0
      let brokerReads = 0

      const passSpy = spyOn(executionCycleModule, 'runRecoveryFirstCyclePass').mockImplementation(() =>
        Effect.sync(() => {
          passCalls += 1
          return {
            outcome: 'RECOVERED' as const,
            action: 'WAITING' as const,
            waitReason: 'JEV_POSITION_HELD' as const,
            observedAt: currentAt,
            cycle: f.baseCycle,
            maximumHoldDueAt: f.maximumHoldDueAt,
            ...(f.schedule.maximumHoldExitAt === undefined ? {} : { maximumHoldExitAt: f.schedule.maximumHoldExitAt }),
            maximumHoldEvaluatedAt: currentAt,
          }
        }),
      )

      try {
        await Effect.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(Date.parse(currentAt))
            const driver = yield* Effect.fromResult(
              makeRecoveryFirstCycleDriver(
                {
                  ...makeDriverInput(noMarketData),
                  reconciliationIntervalMs: 30_000,
                  reconciliationPassTimeoutMs,
                },
                { cycleBindingId: generationHash, recordPass: () => Effect.void },
                makePreparation(),
                policy,
                { _tag: 'Mutation', executionProgram: makeTestProgram() },
                () => Effect.die(new Error('unexpected buildDecision')),
                'mutation autonomous cycle loop',
              ),
            ).pipe(Effect.flatten)

            // Pass 1 succeeds 2s before maximumHoldExitAt (clearing cadence.lastResult, leaving recent lastAttemptAtNanos)
            expect((yield* driver.advance).observation.result).toBe('SUCCESS')
            expect(brokerReads).toBe(1)
            expect(passCalls).toBe(1)

            // Pass 2 wakes at maximumHoldExitAt (within 30s!) and broker reconciliation stalls past timeout
            mode = 'stall'
            yield* TestClock.setTime(exitWindowMs)
            currentAt = f.maximumHoldExitAt
            const permit = yield* Semaphore.make(1)
            const stalled = yield* runRestateAdvanceWithinTimeout(
              permit,
              driver.advance,
              outerTimeoutMs,
              driver.onTimeout,
            ).pipe(Effect.forkChild({ startImmediately: true }))
            yield* Effect.yieldNow
            yield* TestClock.adjust(outerTimeoutMs)
            const timeoutResult = yield* Fiber.join(stalled)

            expect(brokerReads).toBe(2)
            expect(passCalls).toBe(1)
            expect(restrictions).toEqual([])
            expect(timeoutResult.observation).toMatchObject({
              result: 'FAILURE',
              operation: 'reconcile',
            })

            // Pass 3 recovers cleanly once broker responds
            mode = 'healthy'
            yield* TestClock.setTime(exitWindowMs + 31_000)
            currentAt = utcInstantFromEpochMillis(exitWindowMs + 31_000)
            const recovered = yield* driver.advance
            expect(recovered.observation.result).toBe('SUCCESS')
            expect(brokerReads).toBe(3)
            expect(passCalls).toBe(2)
            expect(restrictions).toEqual([])
          }).pipe(
            Effect.provideService(
              BrokerRead,
              makeBrokerReadFor(
                () => currentAt,
                (at) =>
                  Effect.suspend(() => {
                    brokerReads += 1
                    if (mode === 'stall') return Effect.never
                    return Effect.succeed({
                      value: makeBrokerAccount(at),
                      evidence: { requestId: 'acct', status: 200, contentHash: '1'.repeat(64), observedAt: at },
                    })
                  }),
              ),
            ),
            Effect.provideService(
              CycleStore,
              makeCycleStore(() => [f.baseCycle]),
            ),
            Effect.provide(
              makeExecutionStores(
                (at) => Effect.succeed(makeReconciliationAt(at)),
                (reason) => restrictions.push(reason),
              )(() => currentAt),
            ),
            Effect.provide(makeUnusedJevServices()),
            withFixtureIntentStore({}),
            withFixtureMutationStore({}),
            Effect.provideService(JevPositionStore, {
              read: () => Effect.die(new Error('unexpected JevPositionStore.read')),
            }),
            Effect.provide(logs.layer),
            Effect.provide(TestClock.layer()),
          ),
        )
      } finally {
        passSpy.mockRestore()
      }

      const windowMisses = logs.entries.filter(
        (e) => e.message === 'Jev timed exit broker evidence missing in exit window',
      )
      expect(windowMisses).toHaveLength(1)
      expect(windowMisses[0]?.annotations).toMatchObject({
        reason: 'RECONCILIATION_TIMEOUT',
        cycleId: f.baseCycle.identity.cycleId,
      })
    },
  )

  test.each([
    { protectionState: 'absent' as const, offsetFromDueMs: -10_000 },
    { protectionState: 'absent' as const, offsetFromDueMs: 315_728 },
    { protectionState: 'armed' as const, offsetFromDueMs: -10_000 },
    { protectionState: 'armed' as const, offsetFromDueMs: 315_728 },
    { protectionState: 'orphaned' as const, offsetFromDueMs: 315_728 },
  ])(
    'stale broker evidence short-circuits without arming, canceling or restricting ($protectionState, $offsetFromDueMs ms)',
    async ({ protectionState, offsetFromDueMs }) => {
      const f = makeHeldFixture(entryFillAt)
      const evaluatedAt = utcInstantFromEpochMillis(Date.parse(f.maximumHoldDueAt) + offsetFromDueMs)
      const staleAt = utcInstantFromEpochMillis(Date.parse(evaluatedAt) - 65_000)
      const orders =
        protectionState === 'armed'
          ? [f.entryOrder, f.stopOrder, f.targetOrder].map((o) => ({ ...o, observedAt: staleAt }))
          : protectionState === 'orphaned'
            ? [
                { ...f.entryOrder, observedAt: staleAt },
                { ...f.targetOrder, observedAt: staleAt },
              ]
            : [{ ...f.entryOrder, observedAt: staleAt }]
      const recon = makeReconciliationAt(staleAt, {
        positions: [makePosition(staleAt)],
        orders,
      })
      const portfolio = f.makePortfolio(recon, { armed: protectionState !== 'absent' })
      let cancelCalls = 0
      let commitClosingCalls = 0
      const program = makeTestProgram({
        cancelProtectionOrder: () =>
          Effect.sync(() => {
            cancelCalls += 1
            return { _tag: 'NotEligible' as const }
          }),
      })

      const result = await Effect.runPromise(
        TestClock.setTime(Date.parse(evaluatedAt)).pipe(
          Effect.andThen(
            advancePositionProtection({
              input: makeDriverInput(noMarketData),
              cycle: f.baseCycle,
              document: f.document,
              protocol: f.native.protocol,
              policy,
              reconciliation: recon,
              capability: { _tag: 'Mutation', executionProgram: program },
              closeDue: false,
              closeExpiresAt: f.baseCycle.window.executionCloseAt,
            }),
          ),
          withFixtureIntentStore({
            read: (id) =>
              Effect.succeed(Option.some(id === f.protectionIntent.intentId ? f.storedProtection : f.storedEntry)),
            protectionForCycle: () => Effect.succeed(protectionState === 'absent' ? [] : [f.storedProtection]),
            commitClosing: () =>
              Effect.sync(() => {
                commitClosingCalls += 1
                return { record: f.storedProtection, deduplicated: false }
              }),
          }),
          withFixtureMutationStore({
            latest: (_id, op) =>
              Effect.succeed(
                op === MutationOperation.Submit && protectionState !== 'absent' ? f.submitEvent : undefined,
              ),
          }),
          Effect.provideService(JevPositionStore, { read: () => Effect.succeed(portfolio) }),
          Effect.provide(TestClock.layer()),
        ),
      )

      expect(result).toMatchObject({
        _tag: 'Step',
        step: {
          _tag: 'Wait',
          waitReason: 'JEV_POSITION_AWAITING_RECONCILIATION',
          maximumHoldDueAt: f.maximumHoldDueAt,
        },
      })
      expect(cancelCalls).toBe(0)
      expect(commitClosingCalls).toBe(0)
    },
  )

  test.each([
    {
      label: 'inexact reconciliation',
      status: ReconciliationStatus.Discrepancy,
      accountingExact: true,
      unknownOrderCount: 0,
      unknownMutationCount: 0,
    },
    {
      label: 'inexact accounting',
      status: ReconciliationStatus.Exact,
      accountingExact: false,
      unknownOrderCount: 0,
      unknownMutationCount: 0,
    },
    {
      label: 'unknown order',
      status: ReconciliationStatus.Exact,
      accountingExact: true,
      unknownOrderCount: 1,
      unknownMutationCount: 0,
    },
    {
      label: 'unknown mutation',
      status: ReconciliationStatus.Exact,
      accountingExact: true,
      unknownOrderCount: 0,
      unknownMutationCount: 1,
    },
  ] as const)('refuses exit or completion on uncertified position: $label', async (caseDef) => {
    const f = makeHeldFixture(entryFillAt)
    const nowAt = utcInstantFromEpochMillis(Date.parse(f.maximumHoldDueAt) + 5_000)
    const recon = makeReconciliationAt(nowAt, {
      positions: [makePosition(nowAt)],
      orders: [{ ...f.entryOrder, observedAt: nowAt }],
      status: caseDef.status,
      accountingExact: caseDef.accountingExact,
      unknownOrderCount: caseDef.unknownOrderCount,
      unknownMutationCount: caseDef.unknownMutationCount,
    })
    let cancelCalls = 0
    const result = await Effect.runPromise(
      advancePositionProtection({
        input: makeDriverInput(noMarketData),
        cycle: f.baseCycle,
        document: f.document,
        protocol: f.native.protocol,
        policy,
        reconciliation: recon,
        capability: {
          _tag: 'Mutation',
          executionProgram: makeTestProgram({
            cancelProtectionOrder: () =>
              Effect.sync(() => {
                cancelCalls += 1
                return { _tag: 'NotEligible' as const }
              }),
          }),
        },
        closeDue: false,
        closeExpiresAt: f.baseCycle.window.executionCloseAt,
      }).pipe(
        withFixtureIntentStore({
          read: (id) =>
            Effect.succeed(Option.some(id === f.protectionIntent.intentId ? f.storedProtection : f.storedEntry)),
          protectionForCycle: () => Effect.succeed([f.storedProtection]),
        }),
        withFixtureMutationStore({ latest: () => Effect.void as never }),
        Effect.provideService(JevPositionStore, {
          read: () => Effect.die(new Error('should not read uncertified portfolio')),
        }),
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(result).toMatchObject({
      _tag: 'Step',
      step: { _tag: 'Wait', waitReason: 'PROTECTION_AWAITING_RECONCILIATION' },
    })
    expect(cancelCalls).toBe(0)
  })

  test('preempting protective fill completes cleanly without duplicate exit; uncertified flat waits', async () => {
    const f = makeHeldFixture(entryFillAt)
    const nowAt = utcInstantFromEpochMillis(Date.parse(f.maximumHoldDueAt) + 10_000)
    const terminalProtection: StoredIntent = {
      ...f.storedProtection,
      intent: { ...f.storedProtection.intent, state: IntentState.Terminal, terminalOutcome: 'FILLED' as never },
      updatedAt: nowAt,
    }
    const filledOrders: readonly Order[] = [
      { ...f.entryOrder, observedAt: nowAt },
      { ...f.stopOrder, status: OrderStatus.Filled, filledQuantityAtoms: qtyAtoms, observedAt: nowAt },
      { ...f.targetOrder, status: OrderStatus.Canceled, observedAt: nowAt },
    ]
    let cancelCalls = 0
    const program = makeTestProgram({
      cancelProtectionOrder: () =>
        Effect.sync(() => {
          cancelCalls += 1
          return { _tag: 'NotEligible' as const }
        }),
    })

    const runWith = (accountingExact: boolean) =>
      Effect.runPromise(
        TestClock.setTime(Date.parse(nowAt)).pipe(
          Effect.andThen(
            advancePositionProtection({
              input: makeDriverInput(noMarketData),
              cycle: f.baseCycle,
              document: f.document,
              protocol: f.native.protocol,
              policy,
              reconciliation: makeReconciliationAt(nowAt, {
                positions: [],
                orders: filledOrders,
                accountingExact,
              }),
              capability: { _tag: 'Mutation', executionProgram: program },
              closeDue: false,
              closeExpiresAt: f.baseCycle.window.executionCloseAt,
            }),
          ),
          withFixtureIntentStore({
            read: (id) =>
              Effect.succeed(Option.some(id === f.protectionIntent.intentId ? terminalProtection : f.storedEntry)),
            protectionForCycle: () => Effect.succeed([terminalProtection]),
          }),
          withFixtureMutationStore({
            latest: (_id, op) => Effect.succeed(op === MutationOperation.Submit ? f.submitEvent : undefined),
          }),
          Effect.provideService(JevPositionStore, {
            read: () => Effect.die(new Error('flat position should not read portfolio')),
          }),
          Effect.provide(TestClock.layer()),
        ),
      )

    expect(await runWith(false)).toMatchObject({
      _tag: 'Step',
      step: { _tag: 'Wait', waitReason: 'PROTECTION_AWAITING_RECONCILIATION' },
    })
    expect(await runWith(true)).toMatchObject({
      _tag: 'Step',
      step: { _tag: 'Complete' },
    })
    expect(cancelCalls).toBe(0)
  })

  test('post-cancel partial fill refuses lagging position and releases exact residual on certified cut', async () => {
    const f = makeHeldFixture(entryFillAt)
    const nowAt = utcInstantFromEpochMillis(Date.parse(f.maximumHoldDueAt) + 15_000)
    const cancelAt = utcInstantFromEpochMillis(Date.parse(f.maximumHoldExitAt) + 1_000)
    const disposed = '2000000000'
    const remaining = '3000000000'
    const partialCanceledStop: Order = {
      ...f.stopOrder,
      status: OrderStatus.Canceled,
      filledQuantityAtoms: disposed,
      observedAt: nowAt,
    }
    const canceledTarget: Order = {
      ...f.targetOrder,
      status: OrderStatus.Canceled,
      filledQuantityAtoms: '0',
      observedAt: nowAt,
    }
    let cancelCalls = 0
    const program = makeTestProgram({
      cancelProtectionOrder: () =>
        Effect.sync(() => {
          cancelCalls += 1
          return { _tag: 'NotEligible' as const }
        }),
    })

    const terminalProtection: StoredIntent = {
      ...f.storedProtection,
      intent: { ...f.storedProtection.intent, state: IntentState.Terminal, terminalOutcome: 'CANCELED' as never },
      updatedAt: nowAt,
    }
    const runWithQty = (quantityAtoms: string, expectPortfolioRead: boolean) => {
      const recon = makeReconciliationAt(nowAt, {
        positions: quantityAtoms === '0' ? [] : [makePosition(nowAt, entrySymbol, quantityAtoms)],
        orders: [{ ...f.entryOrder, observedAt: nowAt }, partialCanceledStop, canceledTarget],
      })
      return Effect.runPromise(
        TestClock.setTime(Date.parse(nowAt)).pipe(
          Effect.andThen(
            advancePositionProtection({
              input: makeDriverInput(noMarketData),
              cycle: f.baseCycle,
              document: f.document,
              protocol: f.native.protocol,
              policy,
              reconciliation: recon,
              capability: { _tag: 'Mutation', executionProgram: program },
              closeDue: false,
              closeExpiresAt: f.baseCycle.window.executionCloseAt,
            }),
          ),
          withFixtureIntentStore({
            read: (id) =>
              Effect.succeed(Option.some(id === f.protectionIntent.intentId ? terminalProtection : f.storedEntry)),
            protectionForCycle: () => Effect.succeed([terminalProtection]),
          }),
          withFixtureMutationStore({
            latest: (_id, op) => Effect.succeed(op === MutationOperation.Submit ? f.submitEvent : undefined),
          }),
          Effect.provideService(JevPositionStore, {
            read: () =>
              expectPortfolioRead
                ? Effect.succeed(
                    f.makePortfolio(recon, {
                      armed: true,
                      exitRequestedAt: cancelAt,
                      disposalQty: disposed,
                    }),
                  )
                : Effect.die(new Error('lagging position must wait before reading portfolio')),
          }),
          Effect.provide(TestClock.layer()),
        ),
      )
    }

    // Lagging position (still full 5 shares while 2 already filled) must wait
    expect(await runWithQty(qtyAtoms, false)).toMatchObject({
      _tag: 'Step',
      step: { _tag: 'Wait', waitReason: 'PROTECTION_AWAITING_RECONCILIATION' },
    })
    // Certified residual (3 shares) releases exact residual exit without duplicate cancel
    const ready = await runWithQty(remaining, true)
    expect(ready).toMatchObject({
      _tag: 'Ready',
      exitTarget: { reason: JevExitReason.ProtectionReleased, symbols: [entrySymbol] },
    })
    expect(cancelCalls).toBe(0)
  })

  test('post-cancel full fill completes cleanly without duplicate exit', async () => {
    const f = makeHeldFixture(entryFillAt)
    const nowAt = utcInstantFromEpochMillis(Date.parse(f.maximumHoldDueAt) + 20_000)
    const terminalProtection: StoredIntent = {
      ...f.storedProtection,
      intent: { ...f.storedProtection.intent, state: IntentState.Terminal, terminalOutcome: 'FILLED' as never },
      updatedAt: nowAt,
    }
    const recon = makeReconciliationAt(nowAt, {
      positions: [],
      orders: [
        { ...f.entryOrder, observedAt: nowAt },
        { ...f.stopOrder, status: OrderStatus.Filled, filledQuantityAtoms: qtyAtoms, observedAt: nowAt },
        { ...f.targetOrder, status: OrderStatus.Canceled, observedAt: nowAt },
      ],
    })
    let cancelCalls = 0
    const result = await Effect.runPromise(
      TestClock.setTime(Date.parse(nowAt)).pipe(
        Effect.andThen(
          advancePositionProtection({
            input: makeDriverInput(noMarketData),
            cycle: f.baseCycle,
            document: f.document,
            protocol: f.native.protocol,
            policy,
            reconciliation: recon,
            capability: {
              _tag: 'Mutation',
              executionProgram: makeTestProgram({
                cancelProtectionOrder: () =>
                  Effect.sync(() => {
                    cancelCalls += 1
                    return { _tag: 'NotEligible' as const }
                  }),
              }),
            },
            closeDue: false,
            closeExpiresAt: f.baseCycle.window.executionCloseAt,
          }),
        ),
        withFixtureIntentStore({
          read: (id) =>
            Effect.succeed(Option.some(id === f.protectionIntent.intentId ? terminalProtection : f.storedEntry)),
          protectionForCycle: () => Effect.succeed([terminalProtection]),
        }),
        withFixtureMutationStore({
          latest: (_id, op) => Effect.succeed(op === MutationOperation.Submit ? f.submitEvent : undefined),
        }),
        Effect.provideService(JevPositionStore, { read: () => Effect.die(new Error('unexpected portfolio read')) }),
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(result).toMatchObject({ _tag: 'Step', step: { _tag: 'Complete' } })
    expect(cancelCalls).toBe(0)
  })

  test('native protection completion allows co-held universe inventory for v52 concurrent cycles while failing closed for v50 and non-universe symbols', async () => {
    const f = makeHeldFixture(entryFillAt)
    const nowAt = utcInstantFromEpochMillis(Date.parse(f.maximumHoldDueAt) + 20_000)
    const terminalProtection: StoredIntent = {
      ...f.storedProtection,
      intent: { ...f.storedProtection.intent, state: IntentState.Terminal, terminalOutcome: 'FILLED' as never },
      updatedAt: nowAt,
    }
    const decodedV52 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV52Document))
    const v52Document = {
      ...(f.document as Record<string, unknown>),
      strategyDecision: {
        ...(f.document as { readonly strategyDecision: Record<string, unknown> }).strategyDecision,
        evidence: { observation: { protocol: decodedV52 } },
      },
    } as never
    const runWith = (doc: typeof f.document, coHeldSymbol: string, proto = f.native.protocol) => {
      const recon = makeReconciliationAt(nowAt, {
        positions: [{ ...makePosition(nowAt), symbol: coHeldSymbol }],
        orders: [
          { ...f.entryOrder, observedAt: nowAt },
          { ...f.stopOrder, status: OrderStatus.Filled, filledQuantityAtoms: qtyAtoms, observedAt: nowAt },
          { ...f.targetOrder, status: OrderStatus.Canceled, observedAt: nowAt },
        ],
      })
      return Effect.runPromise(
        Effect.result(
          TestClock.setTime(Date.parse(nowAt)).pipe(
            Effect.andThen(
              advancePositionProtection({
                input: makeDriverInput(noMarketData),
                cycle: f.baseCycle,
                document: doc,
                protocol: proto,
                policy,
                reconciliation: recon,
                capability: {
                  _tag: 'Mutation',
                  executionProgram: makeTestProgram({}),
                },
                closeDue: false,
                closeExpiresAt: f.baseCycle.window.executionCloseAt,
              }),
            ),
            withFixtureIntentStore({
              read: (id) =>
                Effect.succeed(Option.some(id === f.protectionIntent.intentId ? terminalProtection : f.storedEntry)),
              protectionForCycle: () => Effect.succeed([terminalProtection]),
            }),
            withFixtureMutationStore({
              latest: (_id, op) => Effect.succeed(op === MutationOperation.Submit ? f.submitEvent : undefined),
            }),
            Effect.provideService(JevPositionStore, {
              read: () => Effect.die(new Error('unexpected portfolio read')),
            }),
            Effect.provide(TestClock.layer()),
          ),
        ),
      )
    }

    // 1. Single-position v50 rejects co-held NVDA inventory on completion.
    const v50Result = await runWith(f.document, 'NVDA', f.native.protocol)
    expect(v50Result._tag).toBe('Failure')

    // 2. Concurrent disjoint v52 completes cleanly when another v52 cycle holds universe symbol NVDA.
    const v52Result = await runWith(v52Document, 'NVDA', decodedV52)
    expect(v52Result._tag).toBe('Success')
    if (v52Result._tag === 'Success') {
      expect(v52Result.success).toMatchObject({ _tag: 'Step', step: { _tag: 'Complete' } })
    }

    // 3. Even v52 fails closed when an unknown non-universe symbol is held.
    const nonUniverseResult = await runWith(v52Document, 'ZZZ', decodedV52)
    expect(nonUniverseResult._tag).toBe('Failure')

    // 4. recoverBoundExecutionContext matches v52's 240m executionModel (and rejects legacy v50's 5m model)
    const v52ExecPolicy = Result.getOrThrow(makeCycleExecutionPolicyFromModel(decodedV52.executionModel))
    if (v52ExecPolicy.schemaVersion !== 'bayn.autonomous-cycle-execution-policy.v3') {
      throw new Error('Expected v3 cycle execution policy')
    }
    const v52BoundCycle: AutonomousCycle = {
      ...f.baseCycle,
      identity: {
        ...f.baseCycle.identity,
        executionPolicy: v52ExecPolicy,
      },
    }
    const v52RecoveryDoc = {
      ...(f.document as Record<string, unknown>),
      bindings: { policyHash: Result.getOrThrow(canonicalHashV1Result(policy)) },
    } as never
    const legacyMismatch = await Effect.runPromise(
      Effect.result(executionCycleModule.recoverBoundExecutionContext(policy, v52BoundCycle, v52RecoveryDoc)),
    )
    expect(legacyMismatch._tag).toBe('Failure')
    const v52Recovered = await Effect.runPromise(
      Effect.result(
        executionCycleModule.recoverBoundExecutionContext(
          policy,
          v52BoundCycle,
          v52RecoveryDoc,
          undefined,
          decodedV52.executionModel,
        ),
      ),
    )
    expect(v52Recovered._tag).toBe('Success')
    if (v52Recovered._tag === 'Success') {
      expect(v52Recovered.success.preparation.executionModel).toEqual(decodedV52.executionModel)
    }
  })

  test('v52 standalone 20 bps STOP_LIMIT protection passes risk evaluation while out-of-policy collars fail closed', async () => {
    const f = makeHeldFixture(entryFillAt)
    const nowAt = utcInstantFromEpochMillis(Date.parse(entryFillAt) + 5_000)
    const decodedV52 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV52Document))
    const baseRecon = makeReconciliationAt(entryFillAt)
    const executionSession = Result.getOrThrow(
      bindCycleExecutionSession({
        cycle: f.baseCycle,
        executionSessionDate: f.baseCycle.identity.executionSessionDate,
        calendar: f.native.snapshot.manifest.calendar,
        executionModel: f.native.protocol.executionModel,
        planningBrokerState: {
          observedAt: entryFillAt,
          contentHash: baseRecon.brokerState.reconciliation.contentHash,
        },
      }),
    )
    const policyHash = Result.getOrThrow(canonicalHashV1Result(policy))
    const { unknownOrderCount: _unknownOrderCount, ...baseRiskBrokerState } = baseRecon.brokerState
    const baseDocument = f.document as unknown as {
      readonly strategyDecision: {
        readonly exitPolicy: { readonly plans: Record<string, { readonly levels: Record<string, unknown> }> }
      }
    } & Record<string, unknown>
    const runArmWithCollar = async (stopLimitPriceMicros: string) => {
      const target = baseDocument.strategyDecision
      const plan = target.exitPolicy.plans['AAPL']!
      const stopPriceMicros = String(plan.levels['stopPriceMicros'])
      const v52Doc = {
        ...baseDocument,
        bindings: {
          strategyDecisionHash: f.entryDecisionHash,
          policyHash,
        },
        executionSession,
        deltaRisk: [
          {
            facts: {
              state: {
                schemaVersion: legacyRiskStateSchemaVersion,
                ...baseRiskBrokerState,
                executionSession,
              },
            },
          },
        ],
        strategyDecision: {
          ...target,
          exitPolicy: {
            ...target.exitPolicy,
            plans: {
              ...target.exitPolicy.plans,
              AAPL: {
                ...plan,
                levels: {
                  ...plan.levels,
                  stopPriceMicros,
                  stopLimitPriceMicros,
                },
              },
            },
          },
        },
      } as unknown as typeof f.document
      // Residual fractional position with zero active protection orders forces standalone STOP_LIMIT arming
      // (non-whole shares cannot arm OCO).
      const recon = makeReconciliationAt(nowAt, {
        positions: [{ ...makePosition(nowAt), quantityAtoms: '500000000' }],
        orders: [{ ...f.entryOrder, observedAt: nowAt }],
      })
      const portfolio = f.makePortfolio(recon, {
        armed: false,
        exitRequestedAt: null,
        disposalQty: String(BigInt(qtyAtoms) - 500_000_000n),
      })
      let committed = 0
      const armMarketData: IntradayMarketDataService = {
        check: Effect.void,
        verifyReference: () => Effect.die(new Error('unexpected verifyReference')),
        loadSnapshot: (query) =>
          Effect.succeed(
            streamingFixtureFromRaw(
              makeIntradayMomentumTestSnapshot(decodedV52, { ...query, archiveWatermarks: [] }, { AAPL: 0.05 }),
              query,
            ).snapshot,
          ),
      }
      const res = await Effect.runPromise(
        Effect.result(
          TestClock.setTime(Date.parse(nowAt)).pipe(
            Effect.andThen(
              advancePositionProtection({
                input: makeDriverInput(armMarketData),
                cycle: f.baseCycle,
                document: v52Doc,
                protocol: decodedV52,
                policy,
                reconciliation: recon,
                capability: {
                  _tag: 'Mutation',
                  executionProgram: makeTestProgram({}),
                },
                closeDue: false,
                closeExpiresAt: f.baseCycle.window.executionCloseAt,
              }),
            ),
            withFixtureIntentStore({
              read: () => Effect.succeed(Option.some(f.storedEntry)),
              protectionForCycle: () => Effect.succeed([]),
              commitClosing: (planned, risk) =>
                Effect.sync(() => {
                  committed += 1
                  return {
                    record: {
                      intent: { ...planned, state: IntentState.Approved, riskDecisionId: risk.decisionId },
                      decision: risk,
                      stateVersion: 1,
                      updatedAt: nowAt,
                    },
                    deduplicated: false,
                  }
                }),
            }),
            withFixtureMutationStore({
              latest: () => Effect.as(Effect.void, undefined),
            }),
            Effect.provideService(JevPositionStore, { read: () => Effect.succeed(portfolio) }),
            Effect.provide(TestClock.layer()),
          ),
        ),
      )
      return { res, committed }
    }

    const baseStop = BigInt(String(baseDocument.strategyDecision.exitPolicy.plans['AAPL']!.levels['stopPriceMicros']))
    const twentyBpLimit = quantizeInstrumentPriceMicros('AAPL', (baseStop * 9_980n + 9_999n) / 10_000n, 'UP').toString()
    const fiftyBpLimit = quantizeInstrumentPriceMicros('AAPL', (baseStop * 9_950n) / 10_000n, 'DOWN').toString()

    const allowed = await runArmWithCollar(twentyBpLimit)
    expect(allowed.res._tag).toBe('Success')
    expect(allowed.committed).toBe(1)

    const blocked = await runArmWithCollar(fiftyBpLimit)
    expect(blocked.res._tag).toBe('Failure')
    if (Result.isFailure(blocked.res)) {
      expect(blocked.res.failure.message).toContain('ADVERSE_SLIPPAGE_EXCEEDED')
    }
    expect(blocked.committed).toBe(0)
  })

  test('retry after durable cancel acceptance awaits publication without duplicate broker cancel', async () => {
    const f = makeHeldFixture(entryFillAt)
    const nowAt = utcInstantFromEpochMillis(Date.parse(f.maximumHoldDueAt) + 5_000)
    const recon = makeReconciliationAt(nowAt, {
      positions: [makePosition(nowAt)],
      orders: [f.entryOrder, f.stopOrder, f.targetOrder].map((o) => ({ ...o, observedAt: nowAt })),
    })
    const portfolio = f.makePortfolio(recon, { armed: true, exitRequestedAt: nowAt })
    let calls = 0
    const result = await Effect.runPromise(
      TestClock.setTime(Date.parse(nowAt)).pipe(
        Effect.andThen(
          advancePositionProtection({
            input: makeDriverInput(noMarketData),
            cycle: f.baseCycle,
            document: f.document,
            protocol: f.native.protocol,
            policy,
            reconciliation: recon,
            capability: {
              _tag: 'Mutation',
              executionProgram: makeTestProgram({
                cancelProtectionOrder: () =>
                  Effect.sync(() => {
                    calls += 1
                    return {
                      _tag: 'Accepted' as const,
                      phase: 'Durable' as const,
                      receipt: {
                        command: {
                          intentId: f.protectionIntent.intentId,
                          accountId,
                          brokerOrderId: f.stopOrder.brokerOrderId,
                          requestedAt: nowAt,
                        },
                        requestHash: 'a'.repeat(64),
                        evidence: {
                          requestId: 'durable-cancel',
                          status: 204,
                          contentHash: 'b'.repeat(64),
                          observedAt: nowAt,
                        },
                      },
                    }
                  }),
              }),
            },
            closeDue: false,
            closeExpiresAt: f.baseCycle.window.executionCloseAt,
          }),
        ),
        withFixtureIntentStore({
          read: (id) =>
            Effect.succeed(Option.some(id === f.protectionIntent.intentId ? f.storedProtection : f.storedEntry)),
          protectionForCycle: () => Effect.succeed([f.storedProtection]),
        }),
        withFixtureMutationStore({
          latest: (_id, op) => Effect.succeed(op === MutationOperation.Submit ? f.submitEvent : undefined),
        }),
        Effect.provideService(JevPositionStore, { read: () => Effect.succeed(portfolio) }),
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(calls).toBe(1)
    expect(result).toMatchObject({
      _tag: 'Step',
      step: { _tag: 'Wait', waitReason: 'PROTECTION_PUBLICATION_PENDING' },
    })
  })

  test('worker restart mid-outage recovers on first fresh cut without duplicate exits', async () => {
    const f = makeHeldFixture(entryFillAt)
    const exitWindowMs = Date.parse(f.maximumHoldExitAt)
    let unavailable = true
    let currentAt = utcInstantFromEpochMillis(exitWindowMs + 10_000)
    let passCalls = 0

    const passSpy = spyOn(executionCycleModule, 'runRecoveryFirstCyclePass').mockImplementation(() =>
      Effect.sync(() => {
        passCalls += 1
        return {
          _tag: 'PostMutationReconciliation' as const,
          cycle: f.baseCycle,
          delayMs: 1_000,
          observedAt: currentAt,
          protectionReleaseCycleId: f.baseCycle.identity.cycleId,
          logContext: {
            cycleId: f.baseCycle.identity.cycleId,
            intentId: f.protectionIntent.intentId,
            mutationAction: 'CANCEL' as const,
            mutationPhase: 'CLOSE' as const,
          },
        }
      }),
    )

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(currentAt))
          const makeDriver = Effect.fromResult(
            makeRecoveryFirstCycleDriver(
              makeDriverInput(noMarketData),
              { cycleBindingId: generationHash, recordPass: () => Effect.void },
              makePreparation(),
              policy,
              { _tag: 'Mutation', executionProgram: makeTestProgram() },
              () => Effect.die(new Error('unexpected buildDecision')),
              'mutation autonomous cycle loop',
            ),
          ).pipe(Effect.flatten)

          const firstDriver = yield* makeDriver
          expect((yield* firstDriver.advance).observation).toMatchObject({
            result: 'FAILURE',
            operation: 'reconcile',
            brokerObservationFailure: 'NO_ADMISSIBLE_CUT',
          })
          expect(passCalls).toBe(0)

          // Simulate restart with a brand-new driver instance
          unavailable = false
          currentAt = utcInstantFromEpochMillis(exitWindowMs + 12_000)
          yield* TestClock.setTime(Date.parse(currentAt))
          const restartedDriver = yield* makeDriver
          const recovered = yield* restartedDriver.advance
          expect(recovered.observation).toMatchObject({
            result: 'SUCCESS',
            waitReason: 'POST_MUTATION_RECONCILIATION',
          })
          expect(passCalls).toBe(1)
        }).pipe(
          Effect.provideService(
            BrokerRead,
            makeBrokerReadFor(
              () => currentAt,
              (at) =>
                unavailable
                  ? Effect.fail(
                      new BrokerReadError({
                        operation: 'preflight',
                        kind: BrokerReadErrorKind.Timeout,
                        retryable: true,
                        observationFailure: 'NO_ADMISSIBLE_CUT',
                        message: 'no admissible cut',
                      }),
                    )
                  : Effect.succeed({
                      value: makeBrokerAccount(at),
                      evidence: { requestId: 'acct', status: 200, contentHash: '1'.repeat(64), observedAt: at },
                    }),
            ),
          ),
          Effect.provideService(
            CycleStore,
            makeCycleStore(() => [f.baseCycle]),
          ),
          Effect.provide(
            makeExecutionStores(
              (at) => Effect.succeed(makeReconciliationAt(at)),
              () => undefined,
            )(() => currentAt),
          ),
          Effect.provide(makeUnusedJevServices()),
          withFixtureIntentStore({}),
          withFixtureMutationStore({}),
          Effect.provideService(JevPositionStore, {
            read: () => Effect.die(new Error('unexpected JevPositionStore.read')),
          }),
          Effect.provide(TestClock.layer()),
        ),
      )
    } finally {
      passSpy.mockRestore()
    }
  })

  test('restart after committed closure reuses existing closure without binding a duplicate exit plan', async () => {
    const f = makeHeldFixture(entryFillAt)
    const nowAt = utcInstantFromEpochMillis(Date.parse(f.maximumHoldDueAt) + 5_000)
    const closeDoc = {
      contentHash: '9'.repeat(64),
      orderedIntentIds: ['8'.repeat(64)],
      createdAt: nowAt,
      expiresAt: f.baseCycle.window.executionCloseAt,
      strategyDecision: { schemaVersion: 'bayn.jev-exit-target.v5', symbols: [entrySymbol] },
    } as never
    const existingClosure: ExecutionCycleClosure = {
      schemaVersion: 'bayn.paper-cycle-closure.v1',
      cycleId: f.baseCycle.identity.cycleId,
      entryDecisionHash: f.entryDecisionHash,
      document: closeDoc,
      contentHash: '7'.repeat(64),
      createdAt: nowAt,
      expiresAt: f.baseCycle.window.executionCloseAt,
    }
    let bindCalls = 0
    const closureStore: ExecutionCycleClosureStoreShape = {
      bind: () =>
        Effect.sync(() => {
          bindCalls += 1
          return existingClosure
        }),
      bindReplan: () => Effect.die(new Error('unexpected bindReplan')),
      read: () => Effect.succeed(Option.some(existingClosure)),
      readLatestReplan: () => Effect.succeed(Option.none()),
      containsIntent: () => Effect.succeed(false),
    }
    const result = await Effect.runPromise(
      ensureExecutionCycleClosure({
        input: { ...makeDriverInput(noMarketData), executionCycleClosureStore: closureStore },
        preparation: makePreparation(),
        policy,
        cycle: f.baseCycle,
        entryDocument: f.document,
        closeWindow: {
          startAt: utcInstantFromEpochMillis(Date.parse(f.baseCycle.window.executionCloseAt) - 300_000),
          submitCutoffAt: f.baseCycle.window.executionCloseAt,
          expiresAt: f.baseCycle.window.executionCloseAt,
        },
        reconcile: Effect.die(new Error('unexpected reconcile for unsettled existing closure')),
        refreshReconciliation: Effect.die(new Error('unexpected refreshReconciliation')),
        existing: existingClosure,
      }).pipe(
        withFixtureIntentStore({
          read: () =>
            Effect.succeed(
              Option.some({
                intent: { ...f.protectionIntent, intentId: '8'.repeat(64), state: IntentState.Acknowledged },
                stateVersion: 1,
                updatedAt: nowAt,
              }),
            ),
        }),
        withFixtureMutationStore({}),
        Effect.provide(makeUnusedJevServices()),
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(result).toEqual({ _tag: 'Close', document: closeDoc })
    expect(bindCalls).toBe(0)
  })

  test('earliestHeldResult and mergeEarliestHeldTiming compare maximumHoldExitAt ?? maximumHoldDueAt and strip stale exit window', () => {
    const f = makeHeldFixture(entryFillAt)
    const nowAt = utcInstantFromEpochMillis(Date.parse(f.maximumHoldDueAt) - 45_000)
    const tPlus10s = utcInstantFromEpochMillis(Date.parse(nowAt) + 10_000)
    const tPlus15s = utcInstantFromEpochMillis(Date.parse(nowAt) + 15_000)
    const tPlus40s = utcInstantFromEpochMillis(Date.parse(nowAt) + 40_000)
    const tPlus45s = utcInstantFromEpochMillis(Date.parse(nowAt) + 45_000)
    const cycleA = { ...f.baseCycle, identity: { ...f.baseCycle.identity, cycleId: '1'.repeat(64) } }
    const cycleB = { ...f.baseCycle, identity: { ...f.baseCycle.identity, cycleId: '2'.repeat(64) } }

    const waitA = {
      outcome: 'RECOVERED' as const,
      action: 'WAITING' as const,
      waitReason: 'JEV_POSITION_HELD' as const,
      observedAt: nowAt,
      cycle: cycleA,
      maximumHoldDueAt: tPlus40s,
      maximumHoldEvaluatedAt: nowAt,
    }
    const waitB = {
      outcome: 'RECOVERED' as const,
      action: 'WAITING' as const,
      waitReason: 'JEV_POSITION_HELD' as const,
      observedAt: nowAt,
      cycle: cycleB,
      maximumHoldDueAt: tPlus45s,
      maximumHoldExitAt: tPlus15s,
      maximumHoldEvaluatedAt: nowAt,
    }
    const heldDue10sNoExit = {
      outcome: 'RECOVERED' as const,
      action: 'WAITING' as const,
      waitReason: 'JEV_POSITION_HELD' as const,
      observedAt: nowAt,
      cycle: cycleA,
      maximumHoldDueAt: tPlus10s,
      maximumHoldEvaluatedAt: nowAt,
    }

    // 1. earliestHeldResult prefers effective wake time (T+15s < T+40s) even when due time is later (T+45s > T+40s)
    expect(earliestHeldResult([waitA, waitB])).toBe(waitB)

    // 2. mergeEarliestHeldTiming strips stale maximumHoldExitAt when earliestHeld has an earlier due time and no exit time
    const stripped = mergeEarliestHeldTiming(waitB, heldDue10sNoExit)
    expect(stripped.maximumHoldDueAt).toBe(tPlus10s)
    expect(stripped.maximumHoldExitAt).toBeUndefined()
    expect('maximumHoldExitAt' in stripped).toBe(false)
    expect(stripped.maximumHoldCycleId).toBe(cycleA.identity.cycleId)

    // 3. mergeEarliestHeldTiming preserves unbound admission cycle identity while recording deadline-owning held cycle ID
    const admissionWait = {
      outcome: 'RECOVERED' as const,
      action: 'WAITING' as const,
      waitReason: 'AWAITING_SUBMISSION_OPEN' as const,
      observedAt: nowAt,
      cycle: cycleB,
    }
    const mergedAdmission = mergeEarliestHeldTiming(admissionWait, heldDue10sNoExit)
    expect(mergedAdmission.cycle).toBe(cycleB)
    expect(mergedAdmission.maximumHoldCycleId).toBe(cycleA.identity.cycleId)
    expect(mergedAdmission.maximumHoldDueAt).toBe(tPlus10s)

    // 4. mergeEarliestHeldTiming keeps result unchanged when result already wakes earlier
    expect(mergeEarliestHeldTiming(heldDue10sNoExit, waitB)).toBe(heldDue10sNoExit)
  })

  test('retains missed-window and hard-deadline tracking across protective cancellation until cycle completes', async () => {
    const f = makeHeldFixture(entryFillAt)
    const exitWindowMs = Date.parse(f.maximumHoldExitAt)
    const dueMs = Date.parse(f.maximumHoldDueAt)
    const logs = makeLogCapture()
    const restrictions: string[] = []
    let unavailable = false
    let activeCycles: readonly AutonomousCycle[] = [f.baseCycle]
    let currentAt = utcInstantFromEpochMillis(exitWindowMs - 5_000)
    let passCalls = 0

    const passSpy = spyOn(executionCycleModule, 'runRecoveryFirstCyclePass').mockImplementation(() =>
      Effect.sync(() => {
        passCalls += 1
        if (passCalls === 1) {
          return {
            outcome: 'RECOVERED' as const,
            action: 'WAITING' as const,
            waitReason: 'JEV_POSITION_HELD' as const,
            observedAt: currentAt,
            cycle: f.baseCycle,
            maximumHoldDueAt: f.maximumHoldDueAt,
            ...(f.schedule.maximumHoldExitAt === undefined ? {} : { maximumHoldExitAt: f.schedule.maximumHoldExitAt }),
            maximumHoldEvaluatedAt: currentAt,
          }
        }
        if (passCalls === 2) {
          return {
            _tag: 'PostMutationReconciliation' as const,
            cycle: f.baseCycle,
            delayMs: 1_000,
            observedAt: currentAt,
            protectionReleaseCycleId: f.baseCycle.identity.cycleId,
            logContext: {
              cycleId: f.baseCycle.identity.cycleId,
              intentId: f.protectionIntent.intentId,
              mutationAction: 'CANCEL' as const,
              mutationPhase: 'CLOSE' as const,
            },
          }
        }
        if (passCalls === 3) {
          return {
            _tag: 'PostMutationReconciliation' as const,
            cycle: f.baseCycle,
            delayMs: 1_000,
            observedAt: currentAt,
            logContext: {
              cycleId: f.baseCycle.identity.cycleId,
              intentId: f.protectionIntent.intentId,
              mutationAction: 'SUBMIT' as const,
              mutationPhase: 'CLOSE' as const,
            },
          }
        }
        activeCycles = []
        return {
          outcome: 'RECOVERED' as const,
          action: 'COMPLETED' as const,
          observedAt: currentAt,
          cycle: f.baseCycle,
        }
      }),
    )

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(currentAt))
          const driver = yield* Effect.fromResult(
            makeRecoveryFirstCycleDriver(
              makeDriverInput(noMarketData),
              { cycleBindingId: generationHash, recordPass: () => Effect.void },
              makePreparation(),
              policy,
              { _tag: 'Mutation', executionProgram: makeTestProgram() },
              () => Effect.die(new Error('unexpected buildDecision')),
              'mutation autonomous cycle loop',
            ),
          ).pipe(Effect.flatten)

          // Pass 1: healthy hold before window opens
          expect((yield* driver.advance).observation).toMatchObject({
            result: 'SUCCESS',
            waitReason: 'JEV_POSITION_HELD',
          })

          // Pass 2: healthy cut cancels protection -> PostMutationReconciliation
          yield* TestClock.setTime(exitWindowMs)
          currentAt = utcInstantFromEpochMillis(exitWindowMs)
          expect((yield* driver.advance).observation).toMatchObject({
            result: 'SUCCESS',
            waitReason: 'POST_MUTATION_RECONCILIATION',
          })
          expect(
            logs.entries.filter((e) => e.message === 'Jev timed exit broker evidence missing in exit window'),
          ).toHaveLength(0)
          expect(logs.entries.filter((e) => e.message === 'Jev timed exit observation gap ended')).toHaveLength(0)

          // Pass 3: broker fails with NO_ADMISSIBLE_CUT while settling cancellation
          unavailable = true
          yield* TestClock.setTime(exitWindowMs + 5_000)
          currentAt = utcInstantFromEpochMillis(exitWindowMs + 5_000)
          expect((yield* driver.advance).observation).toMatchObject({
            result: 'FAILURE',
            operation: 'reconcile',
            brokerObservationFailure: 'NO_ADMISSIBLE_CUT',
          })

          // Pass 4: broker still unavailable past hard deadline
          yield* TestClock.setTime(dueMs + 2_000)
          currentAt = utcInstantFromEpochMillis(dueMs + 2_000)
          expect((yield* driver.advance).observation).toMatchObject({
            result: 'FAILURE',
            operation: 'reconcile',
            brokerObservationFailure: 'NO_ADMISSIBLE_CUT',
          })

          // Pass 5: broker recovers -> submits residual close (PostMutationReconciliation)
          unavailable = false
          yield* TestClock.setTime(dueMs + 5_000)
          currentAt = utcInstantFromEpochMillis(dueMs + 5_000)
          expect((yield* driver.advance).observation).toMatchObject({
            result: 'SUCCESS',
            waitReason: 'POST_MUTATION_RECONCILIATION',
          })

          // Pass 6: close settles -> COMPLETED (no duplicate recovery log, clears track)
          yield* TestClock.setTime(dueMs + 6_000)
          currentAt = utcInstantFromEpochMillis(dueMs + 6_000)
          expect((yield* driver.advance).observation).toMatchObject({
            result: 'SUCCESS',
          })

          // Pass 7: cycle no longer active and broker fails again (after 30s idle cadence) -> no new miss/deadline logs
          unavailable = true
          yield* TestClock.setTime(dueMs + 37_000)
          currentAt = utcInstantFromEpochMillis(dueMs + 37_000)
          expect((yield* driver.advance).observation).toMatchObject({
            result: 'FAILURE',
            operation: 'reconcile',
          })
          expect(passCalls).toBe(4)
          expect(restrictions).toEqual([])
        }).pipe(
          Effect.provideService(
            BrokerRead,
            makeBrokerReadFor(
              () => currentAt,
              (at) =>
                unavailable
                  ? Effect.fail(
                      new BrokerReadError({
                        operation: 'preflight',
                        kind: BrokerReadErrorKind.Timeout,
                        retryable: true,
                        observationFailure: 'NO_ADMISSIBLE_CUT',
                        message: 'missing cut during cancellation settlement',
                      }),
                    )
                  : Effect.succeed({
                      value: makeBrokerAccount(at),
                      evidence: { requestId: 'acct', status: 200, contentHash: '1'.repeat(64), observedAt: at },
                    }),
            ),
          ),
          Effect.provideService(
            CycleStore,
            makeCycleStore(() => activeCycles),
          ),
          Effect.provide(
            makeExecutionStores(
              (at) => Effect.succeed(makeReconciliationAt(at)),
              (reason) => restrictions.push(reason),
            )(() => currentAt),
          ),
          Effect.provide(makeUnusedJevServices()),
          withFixtureIntentStore({}),
          withFixtureMutationStore({}),
          Effect.provideService(JevPositionStore, {
            read: () => Effect.die(new Error('unexpected JevPositionStore.read')),
          }),
          Effect.provide(logs.layer),
          Effect.provide(TestClock.layer()),
        ),
      )
    } finally {
      passSpy.mockRestore()
    }

    const windowMisses = logs.entries.filter(
      (e) => e.message === 'Jev timed exit broker evidence missing in exit window',
    )
    const deadlineMisses = logs.entries.filter(
      (e) => e.message === 'Jev timed exit broker evidence missing at deadline',
    )
    const recoveries = logs.entries.filter((e) => e.message === 'Jev timed exit observation gap ended')
    expect(windowMisses).toHaveLength(1)
    expect(windowMisses[0]?.level).toBe('Warn')
    expect(windowMisses[0]?.annotations).toMatchObject({
      cycleId: f.baseCycle.identity.cycleId,
      reason: 'NO_ADMISSIBLE_CUT',
    })
    expect(deadlineMisses).toHaveLength(1)
    expect(deadlineMisses[0]?.level).toBe('Error')
    expect(deadlineMisses[0]?.annotations).toMatchObject({
      cycleId: f.baseCycle.identity.cycleId,
      reason: 'NO_ADMISSIBLE_CUT',
      deadlineOverrunMs: 2_000,
    })
    expect(recoveries).toHaveLength(1)
    expect(recoveries[0]?.annotations).toMatchObject({
      cycleId: f.baseCycle.identity.cycleId,
      recoveredAfterDeadline: true,
      deadlineOverrunMs: 5_000,
    })
  })

  test('tracks deadline-owning held cycle across merged admission wait and admission terminalization', async () => {
    const f = makeHeldFixture(entryFillAt)
    const heldCycle = f.baseCycle
    const admissionCycle: AutonomousCycle = {
      ...f.baseCycle,
      identity: {
        ...f.baseCycle.identity,
        cycleId: '3'.repeat(64),
      },
      bindings: {},
    }
    const exitWindowMs = Date.parse(f.maximumHoldExitAt)
    const dueMs = Date.parse(f.maximumHoldDueAt)
    const logs = makeLogCapture()
    const restrictions: string[] = []
    let unavailable = false
    let activeCycles: readonly AutonomousCycle[] = [heldCycle, admissionCycle]
    let currentAt = utcInstantFromEpochMillis(exitWindowMs - 5_000)
    let passCalls = 0

    const passSpy = spyOn(executionCycleModule, 'runRecoveryFirstCyclePass').mockImplementation(() =>
      Effect.sync(() => {
        passCalls += 1
        if (passCalls === 1) {
          const heldWait = {
            outcome: 'RECOVERED' as const,
            action: 'WAITING' as const,
            waitReason: 'JEV_POSITION_HELD' as const,
            observedAt: currentAt,
            cycle: heldCycle,
            maximumHoldDueAt: f.maximumHoldDueAt,
            ...(f.schedule.maximumHoldExitAt === undefined ? {} : { maximumHoldExitAt: f.schedule.maximumHoldExitAt }),
            maximumHoldEvaluatedAt: currentAt,
          }
          const admissionWait = {
            outcome: 'RECOVERED' as const,
            action: 'WAITING' as const,
            waitReason: 'AWAITING_SUBMISSION_OPEN' as const,
            observedAt: currentAt,
            cycle: admissionCycle,
          }
          return mergeEarliestHeldTiming(admissionWait, heldWait)
        }
        if (passCalls === 2) {
          activeCycles = [heldCycle]
          return {
            outcome: 'RECOVERED' as const,
            action: 'NO_TRADE' as const,
            observedAt: currentAt,
            cycle: admissionCycle,
          }
        }
        activeCycles = []
        return {
          outcome: 'RECOVERED' as const,
          action: 'COMPLETED' as const,
          observedAt: currentAt,
          cycle: heldCycle,
        }
      }),
    )

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(currentAt))
          const driver = yield* Effect.fromResult(
            makeRecoveryFirstCycleDriver(
              makeDriverInput(noMarketData),
              { cycleBindingId: generationHash, recordPass: () => Effect.void },
              makePreparation(),
              policy,
              { _tag: 'Mutation', executionProgram: makeTestProgram() },
              () => Effect.die(new Error('unexpected buildDecision')),
              'mutation autonomous cycle loop',
            ),
          ).pipe(Effect.flatten)

          // Pass 1: merged admission wait carries heldCycle's deadline and maximumHoldCycleId
          expect((yield* driver.advance).observation).toMatchObject({
            result: 'SUCCESS',
            waitReason: 'AWAITING_SUBMISSION_OPEN',
          })

          // Pass 2: admission cycle terminalizes -> must NOT clear heldCycle's track
          yield* TestClock.setTime(exitWindowMs - 2_000)
          currentAt = utcInstantFromEpochMillis(exitWindowMs - 2_000)
          expect((yield* driver.advance).observation).toMatchObject({
            result: 'SUCCESS',
            outcome: 'RECOVERED',
            recoveryAction: 'NO_TRADE',
          })

          // Pass 3: broker fails during execution window -> Warn must name heldCycle (NOT admissionCycle)
          unavailable = true
          yield* TestClock.setTime(exitWindowMs + 5_000)
          currentAt = utcInstantFromEpochMillis(exitWindowMs + 5_000)
          expect((yield* driver.advance).observation).toMatchObject({
            result: 'FAILURE',
            operation: 'reconcile',
            brokerObservationFailure: 'NO_ADMISSIBLE_CUT',
          })

          // Pass 4: broker still unavailable past hard deadline -> Error must name heldCycle
          yield* TestClock.setTime(dueMs + 3_000)
          currentAt = utcInstantFromEpochMillis(dueMs + 3_000)
          expect((yield* driver.advance).observation).toMatchObject({
            result: 'FAILURE',
            operation: 'reconcile',
            brokerObservationFailure: 'NO_ADMISSIBLE_CUT',
          })

          // Pass 5: broker recovers and heldCycle completes -> Info recovery names heldCycle and clears track
          unavailable = false
          yield* TestClock.setTime(dueMs + 6_000)
          currentAt = utcInstantFromEpochMillis(dueMs + 6_000)
          expect((yield* driver.advance).observation).toMatchObject({
            result: 'SUCCESS',
            outcome: 'RECOVERED',
            recoveryAction: 'COMPLETED',
          })
          expect(passCalls).toBe(3)
          expect(restrictions).toEqual([])
        }).pipe(
          Effect.provideService(
            BrokerRead,
            makeBrokerReadFor(
              () => currentAt,
              (at) =>
                unavailable
                  ? Effect.fail(
                      new BrokerReadError({
                        operation: 'preflight',
                        kind: BrokerReadErrorKind.Timeout,
                        retryable: true,
                        observationFailure: 'NO_ADMISSIBLE_CUT',
                        message: 'missing cut for held cycle after admission closed',
                      }),
                    )
                  : Effect.succeed({
                      value: makeBrokerAccount(at),
                      evidence: { requestId: 'acct', status: 200, contentHash: '1'.repeat(64), observedAt: at },
                    }),
            ),
          ),
          Effect.provideService(
            CycleStore,
            makeCycleStore(() => activeCycles),
          ),
          Effect.provide(
            makeExecutionStores(
              (at) => Effect.succeed(makeReconciliationAt(at)),
              (reason) => restrictions.push(reason),
            )(() => currentAt),
          ),
          Effect.provide(makeUnusedJevServices()),
          withFixtureIntentStore({}),
          withFixtureMutationStore({}),
          Effect.provideService(JevPositionStore, {
            read: () => Effect.die(new Error('unexpected JevPositionStore.read')),
          }),
          Effect.provide(logs.layer),
          Effect.provide(TestClock.layer()),
        ),
      )
    } finally {
      passSpy.mockRestore()
    }

    const windowMisses = logs.entries.filter(
      (e) => e.message === 'Jev timed exit broker evidence missing in exit window',
    )
    const deadlineMisses = logs.entries.filter(
      (e) => e.message === 'Jev timed exit broker evidence missing at deadline',
    )
    const recoveries = logs.entries.filter((e) => e.message === 'Jev timed exit observation gap ended')
    expect(windowMisses).toHaveLength(1)
    expect(windowMisses[0]?.level).toBe('Warn')
    expect(windowMisses[0]?.annotations).toMatchObject({
      cycleId: heldCycle.identity.cycleId,
      reason: 'NO_ADMISSIBLE_CUT',
    })
    expect(deadlineMisses).toHaveLength(1)
    expect(deadlineMisses[0]?.level).toBe('Error')
    expect(deadlineMisses[0]?.annotations).toMatchObject({
      cycleId: heldCycle.identity.cycleId,
      reason: 'NO_ADMISSIBLE_CUT',
      deadlineOverrunMs: 3_000,
    })
    expect(recoveries).toHaveLength(1)
    expect(recoveries[0]?.annotations).toMatchObject({
      cycleId: heldCycle.identity.cycleId,
      recoveredAfterDeadline: true,
      deadlineOverrunMs: 6_000,
    })
  })

  test.each([
    { elapsedMs: 0, recordingMs: 0, waitReason: 'JEV_POSITION_AWAITING_RECONCILIATION', expectedDelayMs: 1_250 },
    { elapsedMs: 0, recordingMs: 500, waitReason: 'MUTATION_RECOVERY_BACKOFF', expectedDelayMs: 750 },
    { elapsedMs: 0, recordingMs: 1_250, waitReason: 'JEV_POSITION_AWAITING_RECONCILIATION', expectedDelayMs: 1 },
    { elapsedMs: 1_250, recordingMs: 0, waitReason: 'JEV_POSITION_AWAITING_RECONCILIATION', expectedDelayMs: 5_000 },
    { elapsedMs: 1_250, recordingMs: 0, waitReason: 'MUTATION_RECOVERY_BACKOFF', expectedDelayMs: 5_000 },
  ] as const)(
    'v59 keeps the next hold or evidence wake during $waitReason ($elapsedMs ms into the first window, $recordingMs ms recording)',
    async ({ elapsedMs, recordingMs, waitReason, expectedDelayMs }) => {
      const { baseCycle, plan } = makeHeldFixture(entryFillAt)
      if (plan.schemaVersion !== 'bayn.jev-funded-exit-plan.v4') throw new Error('Expected a funded long plan')
      const held = { ...plan, levels: { ...plan.levels, maximumHoldingMinutes: 149 } }
      const observedAt = utcInstantFromEpochMillis(Date.parse('2026-09-04T19:00:10.000Z') + elapsedMs)
      const digits = waitReason === 'MUTATION_RECOVERY_BACKOFF' ? ['2', '1', '3'] : ['1', '2']
      const { store, driver, protocol } = concurrentV59Fixture(baseCycle, digits, TestClock.adjust(recordingMs))
      const scan = spyOn(boundExecution, 'executeBoundExecutionCycle').mockImplementation(
        (_input, _preparation, _policy, cycle) => {
          if (cycle.identity.cycleId === '3'.repeat(64))
            return Effect.succeed({ _tag: 'Wait', waitReason: 'MUTATION_RECOVERY_BACKOFF', observedAt })
          const fill =
            cycle.identity.cycleId === '1'.repeat(64) ? '2026-09-04T16:31:40.000Z' : '2026-09-04T16:31:41.250Z'
          const schedule = jevMaximumHoldSchedule(fill, held, protocol)
          const due = observedAt >= (schedule.maximumHoldExitAt ?? schedule.maximumHoldDueAt)
          return Effect.succeed({
            _tag: 'Wait',
            waitReason: due ? 'JEV_POSITION_AWAITING_RECONCILIATION' : 'JEV_POSITION_HELD',
            observedAt,
            maximumHoldEvaluatedAt: observedAt,
            ...schedule,
          })
        },
      )
      try {
        const step = await Effect.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(Date.parse(observedAt))
            const command = { controllerKey, epoch: 1, sequence: 0, issuedAt: observedAt, sourceRevision }
            const { observation, _tag, receiptHash, nextDelayMs, nextWakeAt } = yield* advanceExecutionOnce(
              command,
              yield* driver,
            )
            return yield* Effect.fromResult(
              decodeExecutionAdvanceStepResult({
                completedAt: yield* currentUtcInstant,
                observation,
                outcome: { _tag, receiptHash, nextDelayMs, nextWakeAt },
              }),
            )
          }).pipe(
            Effect.provideService(
              BrokerRead,
              makeBrokerReadFor(
                () => observedAt,
                (at) =>
                  Effect.succeed({
                    value: makeBrokerAccount(at),
                    evidence: { requestId: 'acct', status: 200, contentHash: '1'.repeat(64), observedAt: at },
                  }),
              ),
            ),
            Effect.provideService(CycleStore, store),
            Effect.provide(
              makeExecutionStores(
                (at) => Effect.succeed(makeReconciliationAt(at)),
                () => undefined,
              )(() => observedAt),
            ),
            Effect.provide(makeUnusedJevServices()),
            withFixtureIntentStore({}),
            withFixtureMutationStore({}),
            Effect.provideService(JevPositionStore, { read: () => Effect.die(new Error('unexpected position read')) }),
            Effect.provide(TestClock.layer()),
          ),
        )
        const expectedWake = utcInstantFromEpochMillis(Date.parse(observedAt) + recordingMs + expectedDelayMs)
        expect(step.observation).toMatchObject({ result: 'SUCCESS', waitReason })
        expect(step.outcome.nextWakeAt).toBe(expectedWake)
        expect(step.outcome.nextDelayMs).toBe(expectedDelayMs)
        expect(Result.getOrThrow(executionControllerSuccessorSchedule({}, step)).nextDueAt).toBe(expectedWake)
      } finally {
        scan.mockRestore()
      }
    },
  )

  const unresolvedWaits = [
    'JEV_POSITION_AWAITING_RECONCILIATION',
    'PROTECTION_AWAITING_RECONCILIATION',
    'CLOSE_RECONCILIATION_PENDING',
    'COMPLETION_EVIDENCE_PENDING',
  ] as const
  test.each(['outage', 'stale', 'borrowed', 'pending', 'mixed pending', ...unresolvedWaits] as const)(
    'tracks each held v59 deadline across concurrent waits (%s)',
    async (scenario) => {
      const unresolved = unresolvedWaits.find((reason) => reason === scenario)
      const f = makeHeldFixture(entryFillAt)
      const exitWindowMs = Date.parse(f.maximumHoldExitAt)
      const logs = makeLogCapture()
      const restrictions: string[] = []
      const { cycles, store, driver: makeDriver, protocol } = concurrentV59Fixture(f.baseCycle, ['1', '2', '3', '4'])
      const ids = cycles.map((cycle) => cycle.identity.cycleId)
      let unavailable = false
      const dueMs = Date.parse(f.maximumHoldDueAt)
      let currentAt = utcInstantFromEpochMillis(exitWindowMs - 5_000)
      const siblingHold = (cycleId: string, side: OrderSide) => {
        if (baseNative.portfolio.purpose !== JevPurpose.Manage) throw Error('missing fixture portfolio')
        const symbol = side === OrderSide.Buy ? 'NVDA' : 'QQQ'
        const quote = {
          provider: 'alpaca',
          feed: market.feed,
          delay_class: market.delayClass,
          universe_id: market.universeId,
          universe_symbol_hash: market.universeSymbolHash,
          schema_version: 1,
          symbol,
          source_partition: 0,
          source_topic: market.sourceTopics.quotes,
          source_offset: '23',
          market_session: 'regular',
          event_at: currentAt,
          ingested_at: currentAt,
          bid_price: 100.0999999,
          ask_price: 100.1000001,
          bid_size: 100,
          ask_size: 300,
        }
        return {
          schemaVersion: 'bayn.jev-position-hold.v1' as const,
          entryDecisionHash: baseNative.portfolio.entryDecisionHash,
          validUntil: f.maximumHoldDueAt,
          evidence: {
            cycleId,
            protocol: Result.getOrThrow(decodeJevProtocol(protocol)),
            authorityGenerationHash: generationHash,
            symbol,
            sessionDate: f.baseCycle.identity.executionSessionDate,
            observedAt: currentAt,
            portfolio: {
              ...baseNative.portfolio,
              entryFills: [{ ...baseNative.portfolio.entryFills[0]!, symbol, side, intentId: cycleId }],
              entryIntentIds: [cycleId],
            },
            source: { manifest: {}, rows: { bars: [], quotes: [quote], trades: [] } },
          },
        }
      }
      const scans: string[] = []
      const scanSpy = spyOn(boundExecution, 'executeBoundExecutionCycle').mockImplementation(
        (_input, _preparation, _policy, cycle) =>
          Effect.sync(() => {
            scans.push(cycle.identity.cycleId)
            const stale = scenario !== 'outage' && Date.parse(currentAt) >= dueMs
            if (
              stale &&
              (scenario === 'pending' || (scenario === 'mixed pending' && cycle.identity.cycleId === ids[0]))
            ) {
              return { _tag: 'Wait' as const, observedAt: currentAt, waitReason: 'BROKER_OBSERVATION_PENDING' as const }
            }
            if (stale && unresolved) {
              return {
                _tag: 'Wait' as const,
                observedAt: currentAt,
                waitReason: unresolved,
              }
            }
            if (stale && scenario === 'borrowed' && cycle.identity.cycleId === ids[0]) {
              return { _tag: 'Wait' as const, observedAt: currentAt, waitReason: 'MUTATION_RECOVERY_BACKOFF' as const }
            }
            const offset = ids.indexOf(cycle.identity.cycleId) * 1_000
            return {
              _tag: 'Wait' as const,
              waitReason: stale ? ('JEV_POSITION_AWAITING_RECONCILIATION' as const) : ('JEV_POSITION_HELD' as const),
              observedAt: currentAt,
              ...(!stale && (offset === 1_000 || offset === 2_000)
                ? {
                    positionHold: siblingHold(
                      cycle.identity.cycleId,
                      offset === 1_000 ? OrderSide.Buy : OrderSide.Sell,
                    ),
                  }
                : {}),
              maximumHoldDueAt: utcInstantFromEpochMillis(dueMs + offset),
              maximumHoldExitAt: utcInstantFromEpochMillis(exitWindowMs + offset),
              maximumHoldEvaluatedAt: currentAt,
            }
          }),
      )
      try {
        await Effect.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(Date.parse(currentAt))
            const driver = yield* makeDriver

            // Both healthy scans return the earlier deadline.
            const first = yield* driver.advance
            expect(first.nextWakeAt).toBe(f.maximumHoldExitAt)
            expect(first.result).toMatchObject({ cycle: { identity: { cycleId: ids[0] } } })
            const timing = { observedAt: currentAt, eventAt: currentAt, ingestedAt: currentAt }
            const marks = [
              {
                ...timing,
                entryId: ids[1],
                symbol: 'NVDA',
                side: 'BUY',
                priceMicros: '100099999',
                oppositePriceMicros: '100100001',
                displayedShares: 100,
              },
              {
                ...timing,
                entryId: ids[2],
                symbol: 'QQQ',
                side: 'SELL',
                priceMicros: '100100001',
                oppositePriceMicros: '100099999',
                displayedShares: 300,
              },
            ] as const
            expect(first.observation.result === 'SUCCESS' && first.observation.positionMarks).toEqual(marks)
            expect(
              yield* Schema.decodeUnknownEffect(
                RetainedAutonomousCyclePassObservationSchema,
                strictParseOptions,
              )(first.observation),
            ).toEqual(first.observation)
            currentAt = utcInstantFromEpochMillis(exitWindowMs - 4_000)
            yield* TestClock.setTime(Date.parse(currentAt))
            yield* driver.advance

            // Each cycle logs a missing cut once in its exit window.
            unavailable = true
            currentAt = utcInstantFromEpochMillis(exitWindowMs + 2_000)
            yield* TestClock.setTime(Date.parse(currentAt))
            yield* driver.advance
            currentAt = utcInstantFromEpochMillis(exitWindowMs + 4_000)
            yield* TestClock.setTime(Date.parse(currentAt))
            yield* driver.advance

            if (scenario !== 'outage') {
              // Preflight succeeds, but each cycle must check its own broker evidence.
              unavailable = false
              for (const offset of [4_000, 6_000]) {
                currentAt = utcInstantFromEpochMillis(dueMs + offset)
                yield* TestClock.setTime(Date.parse(currentAt))
                const { result } = yield* driver.advance
                if (scenario === 'borrowed') {
                  expect(result).toMatchObject({
                    waitReason: 'MUTATION_RECOVERY_BACKOFF',
                    cycle: { identity: { cycleId: ids[0] } },
                    maximumHoldCycleId: ids[1],
                  })
                }
              }
              return
            }
            // Recovery again selects the earlier cycle while all are observed.
            unavailable = false
            currentAt = utcInstantFromEpochMillis(exitWindowMs + 6_000)
            yield* TestClock.setTime(Date.parse(currentAt))
            yield* driver.advance
            currentAt = utcInstantFromEpochMillis(exitWindowMs + 7_000)
            yield* TestClock.setTime(Date.parse(currentAt))
            yield* driver.advance

            // In a later outage all deadlines pass before the next fresh observation.
            unavailable = true
            for (const offset of [4_000, 6_000]) {
              currentAt = utcInstantFromEpochMillis(dueMs + offset)
              yield* TestClock.setTime(Date.parse(currentAt))
              const pending = yield* driver.advance
              expect(pending.observation).toMatchObject({ result: 'SUCCESS', waitReason: 'BROKER_OBSERVATION_PENDING' })
              expect(pending.observation).not.toHaveProperty('positionMarks')
              expect(pending.nextDelayMs).toBe(1_000)
            }
          }).pipe(
            Effect.provideService(
              BrokerRead,
              makeBrokerReadFor(
                () => currentAt,
                (at) =>
                  unavailable
                    ? Effect.fail(
                        new BrokerReadError({
                          operation: 'preflight',
                          retryable: true,
                          message: 'broker observation unavailable',
                          ...(Date.parse(at) < dueMs
                            ? { kind: BrokerReadErrorKind.Timeout, observationFailure: 'NO_ADMISSIBLE_CUT' as const }
                            : { kind: BrokerReadErrorKind.ObservationPending }),
                        }),
                      )
                    : Effect.succeed({
                        value: makeBrokerAccount(at),
                        evidence: {
                          requestId: `req-${at}`,
                          status: 200,
                          contentHash: Result.getOrThrow(canonicalHashV1Result(at)),
                          observedAt: at,
                        },
                      }),
              ),
            ),
            Effect.provideService(CycleStore, store),
            Effect.provide(
              makeExecutionStores(
                (at) => Effect.succeed(makeReconciliationAt(at)),
                (reason) => restrictions.push(reason),
              )(() => currentAt),
            ),
            Effect.provide(makeUnusedJevServices()),
            withFixtureIntentStore({}),
            withFixtureMutationStore({}),
            Effect.provideService(JevPositionStore, {
              read: () => Effect.die(new Error('unexpected JevPositionStore.read')),
            }),
            Effect.provide(logs.layer),
            Effect.provide(TestClock.layer()),
          ),
        )
      } finally {
        scanSpy.mockRestore()
      }

      expect(scans).toEqual([...ids, ...ids, ...ids, ...ids])
      const deadlines = logs.entries.filter((e) => e.message === 'Jev timed exit broker evidence missing at deadline')
      const windowMisses = logs.entries.filter(
        (e) => e.message === 'Jev timed exit broker evidence missing in exit window',
      )
      const recoveries = logs.entries.filter((e) => e.message === 'Jev timed exit observation gap ended')
      const due = unresolved ? [] : scenario === 'borrowed' ? ids.slice(1) : ids
      for (const [signals, expected] of [
        [deadlines, due],
        [windowMisses, ids],
        [recoveries, scenario === 'outage' ? ids : []],
      ] as const) {
        expect(signals).toHaveLength(expected.length)
        expect(new Set(signals.map((e) => e.annotations['cycleId']))).toEqual(new Set(expected))
      }
      for (const id of due) {
        const index = ids.indexOf(id)
        expect(deadlines.find((e) => e.annotations['cycleId'] === id)?.annotations).toMatchObject({
          fillTiming: 'UNVERIFIED',
          reason:
            scenario === 'outage' || scenario === 'pending' || (scenario === 'mixed pending' && index === 0)
              ? 'BROKER_OBSERVATION_PENDING'
              : 'STALE_BROKER_EVIDENCE',
          deadlineOverrunMs: 4_000 - index * 1_000,
        })
      }
      expect(restrictions).toEqual([])
    },
  )

  test('cold-restarted driver with an active bound cycle retries NO_ADMISSIBLE_CUT in 1s and exits on first fresh cut', async () => {
    const f = makeHeldFixture(entryFillAt)
    const exitWindowMs = Date.parse(f.maximumHoldExitAt)
    let unavailable = true
    let currentAt = utcInstantFromEpochMillis(exitWindowMs + 2_000)
    let passCalls = 0
    let cancels = 0

    const passSpy = spyOn(executionCycleModule, 'runRecoveryFirstCyclePass').mockImplementation(() =>
      Effect.sync(() => {
        passCalls += 1
        cancels += 1
        return {
          _tag: 'PostMutationReconciliation' as const,
          cycle: f.baseCycle,
          delayMs: 1_000,
          observedAt: currentAt,
          protectionReleaseCycleId: f.baseCycle.identity.cycleId,
          logContext: {
            cycleId: f.baseCycle.identity.cycleId,
            intentId: f.protectionIntent.intentId,
            mutationAction: 'CANCEL' as const,
            mutationPhase: 'CLOSE' as const,
          },
        }
      }),
    )

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(currentAt))
          const restartedDriver = yield* Effect.fromResult(
            makeRecoveryFirstCycleDriver(
              makeDriverInput(noMarketData),
              { cycleBindingId: generationHash, recordPass: () => Effect.void },
              makePreparation(),
              policy,
              { _tag: 'Mutation', executionProgram: makeTestProgram() },
              () => Effect.die(new Error('unexpected buildDecision')),
              'mutation autonomous cycle loop',
            ),
          ).pipe(Effect.flatten)

          const failed = yield* restartedDriver.advance
          expect(failed.observation).toMatchObject({
            result: 'FAILURE',
            operation: 'reconcile',
            brokerObservationFailure: 'NO_ADMISSIBLE_CUT',
          })
          expect(failed.nextDelayMs).toBe(1_000)
          expect(passCalls).toBe(0)

          unavailable = false
          currentAt = utcInstantFromEpochMillis(exitWindowMs + 3_000)
          yield* TestClock.setTime(Date.parse(currentAt))
          const recovered = yield* restartedDriver.advance
          expect(recovered.observation).toMatchObject({
            result: 'SUCCESS',
            waitReason: 'POST_MUTATION_RECONCILIATION',
          })
          expect(passCalls).toBe(1)
          expect(cancels).toBe(1)
        }).pipe(
          Effect.provideService(
            BrokerRead,
            makeBrokerReadFor(
              () => currentAt,
              (at) =>
                unavailable
                  ? Effect.fail(
                      new BrokerReadError({
                        operation: 'preflight',
                        kind: BrokerReadErrorKind.Timeout,
                        retryable: true,
                        observationFailure: 'NO_ADMISSIBLE_CUT',
                        message: 'no admissible cut after restart',
                      }),
                    )
                  : Effect.succeed({
                      value: makeBrokerAccount(at),
                      evidence: { requestId: 'acct', status: 200, contentHash: '1'.repeat(64), observedAt: at },
                    }),
            ),
          ),
          Effect.provideService(
            CycleStore,
            makeCycleStore(() => [f.baseCycle]),
          ),
          Effect.provide(
            makeExecutionStores(
              (at) => Effect.succeed(makeReconciliationAt(at)),
              () => undefined,
            )(() => currentAt),
          ),
          Effect.provide(makeUnusedJevServices()),
          withFixtureIntentStore({}),
          withFixtureMutationStore({}),
          Effect.provideService(JevPositionStore, {
            read: () => Effect.die(new Error('unexpected JevPositionStore.read')),
          }),
          Effect.provide(TestClock.layer()),
        ),
      )
    } finally {
      passSpy.mockRestore()
    }
  })

  test('inner ReconciliationPassTimeoutError does not return a stale cached failure for 30s on subsequent wake', async () => {
    const f = makeHeldFixture(entryFillAt)
    const exitWindowMs = Date.parse(f.maximumHoldExitAt)
    let currentAt = utcInstantFromEpochMillis(exitWindowMs)
    let mode: 'timeout' | 'healthy' = 'timeout'
    let reconAttempts = 0
    let passCalls = 0
    const restrictions: string[] = []

    const passSpy = spyOn(executionCycleModule, 'runRecoveryFirstCyclePass').mockImplementation(() =>
      Effect.sync(() => {
        passCalls += 1
        return {
          _tag: 'PostMutationReconciliation' as const,
          cycle: f.baseCycle,
          delayMs: 1_000,
          observedAt: currentAt,
          protectionReleaseCycleId: f.baseCycle.identity.cycleId,
          logContext: {
            cycleId: f.baseCycle.identity.cycleId,
            intentId: f.protectionIntent.intentId,
            mutationAction: 'CANCEL' as const,
            mutationPhase: 'CLOSE' as const,
          },
        }
      }),
    )

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(currentAt))
          const driver = yield* Effect.fromResult(
            makeRecoveryFirstCycleDriver(
              {
                ...makeDriverInput(noMarketData),
                reconciliationIntervalMs: 30_000,
                reconciliationPassTimeoutMs: 500,
              },
              { cycleBindingId: generationHash, recordPass: () => Effect.void },
              makePreparation(),
              policy,
              { _tag: 'Mutation', executionProgram: makeTestProgram() },
              () => Effect.die(new Error('unexpected buildDecision')),
              'mutation autonomous cycle loop',
            ),
          ).pipe(Effect.flatten)

          // Pass 1 fails with an inner ReconciliationPassTimeoutError (slow persistence).
          const timedOut = yield* driver.advance.pipe(Effect.forkChild({ startImmediately: true }))
          yield* Effect.yieldNow
          yield* TestClock.adjust(500)
          const first = yield* Fiber.join(timedOut)
          expect(first.observation).toMatchObject({ result: 'FAILURE', operation: 'reconcile' })
          expect(reconAttempts).toBe(1)
          expect(passCalls).toBe(0)
          expect(restrictions).toEqual([])

          // Fresh broker cut arrives 1s later (well inside the 30s reconciliationIntervalMs).
          mode = 'healthy'
          currentAt = utcInstantFromEpochMillis(exitWindowMs + 1_500)
          yield* TestClock.setTime(Date.parse(currentAt))
          const recovered = yield* driver.advance
          expect(recovered.observation).toMatchObject({
            result: 'SUCCESS',
            waitReason: 'POST_MUTATION_RECONCILIATION',
          })
          expect(reconAttempts).toBe(2)
          expect(passCalls).toBe(1)
          expect(restrictions).toEqual([])
        }).pipe(
          Effect.provideService(
            BrokerRead,
            makeBrokerReadFor(
              () => currentAt,
              (at) =>
                Effect.succeed({
                  value: makeBrokerAccount(at),
                  evidence: { requestId: 'acct', status: 200, contentHash: '1'.repeat(64), observedAt: at },
                }),
            ),
          ),
          Effect.provideService(
            CycleStore,
            makeCycleStore(() => [f.baseCycle]),
          ),
          Effect.provide(
            makeExecutionStores(
              (at) =>
                Effect.suspend(() => {
                  reconAttempts += 1
                  if (mode === 'timeout')
                    return Effect.sleep(1_000).pipe(Effect.andThen(Effect.succeed(makeReconciliationAt(at))))
                  return Effect.succeed(makeReconciliationAt(at))
                }),
              (reason) => restrictions.push(reason),
            )(() => currentAt),
          ),
          Effect.provide(makeUnusedJevServices()),
          withFixtureIntentStore({}),
          withFixtureMutationStore({}),
          Effect.provideService(JevPositionStore, {
            read: () => Effect.die(new Error('unexpected JevPositionStore.read')),
          }),
          Effect.provide(TestClock.layer()),
        ),
      )
    } finally {
      passSpy.mockRestore()
    }
  })

  test('merged held and admission wait without positionMarks strips entry availableAt from observation while keeping hold wake', async () => {
    const f = makeHeldFixture(entryFillAt)
    const exitWindowMs = Date.parse(f.maximumHoldExitAt)
    const currentAt = utcInstantFromEpochMillis(exitWindowMs - 10_000)
    const entryAvailableAt = utcInstantFromEpochMillis(exitWindowMs + 600_000)
    const admissionCycle: AutonomousCycle = {
      ...f.baseCycle,
      identity: { ...f.baseCycle.identity, cycleId: '3'.repeat(64) },
      bindings: {},
      createdAt: currentAt,
      updatedAt: currentAt,
    }

    const passSpy = spyOn(executionCycleModule, 'runRecoveryFirstCyclePass').mockImplementation(() =>
      Effect.sync(() =>
        mergeEarliestHeldTiming(
          {
            outcome: 'RECOVERED' as const,
            action: 'WAITING' as const,
            observedAt: currentAt,
            cycle: admissionCycle,
            readiness: {
              reason: DecisionReadinessReason.SignalWindowObserved,
              message: 'Next entry window is 10m away',
              availableAt: entryAvailableAt,
            },
          },
          {
            outcome: 'RECOVERED' as const,
            action: 'WAITING' as const,
            waitReason: 'JEV_POSITION_HELD' as const,
            observedAt: currentAt,
            cycle: f.baseCycle,
            maximumHoldDueAt: f.maximumHoldDueAt,
            ...(f.schedule.maximumHoldExitAt === undefined ? {} : { maximumHoldExitAt: f.schedule.maximumHoldExitAt }),
            maximumHoldEvaluatedAt: currentAt,
          },
        ),
      ),
    )

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(currentAt))
          const driver = yield* Effect.fromResult(
            makeRecoveryFirstCycleDriver(
              makeDriverInput(noMarketData),
              { cycleBindingId: generationHash, recordPass: () => Effect.void },
              makePreparation(),
              policy,
              { _tag: 'Mutation', executionProgram: makeTestProgram() },
              () => Effect.die(new Error('unexpected buildDecision')),
              'mutation autonomous cycle loop',
            ),
          ).pipe(Effect.flatten)

          const advanced = yield* driver.advance
          expect(advanced.observation.result).toBe('SUCCESS')
          if (advanced.observation.result === 'SUCCESS') {
            expect(advanced.observation.positionMarks).toBeUndefined()
            expect(advanced.observation.readiness?.availableAt).toBeUndefined()
          }
          expect(advanced.nextWakeAt).toBe(utcInstantFromEpochMillis(Date.parse(currentAt) + 5_000))
          const schedule = Result.getOrThrow(
            executionControllerSuccessorSchedule(
              {},
              {
                completedAt: currentAt,
                observation: advanced.observation,
                outcome: {
                  _tag: ExecutionControllerOutcome.Waiting,
                  ...(advanced.nextWakeAt === undefined ? {} : { nextWakeAt: advanced.nextWakeAt }),
                },
              },
            ),
          )
          expect(schedule.marketEligibleAt).toBeUndefined()
          expect(schedule.nextDueAt).toBe(advanced.nextWakeAt)
        }).pipe(
          Effect.provideService(
            BrokerRead,
            makeBrokerReadFor(
              () => currentAt,
              (at) =>
                Effect.succeed({
                  value: makeBrokerAccount(at),
                  evidence: { requestId: 'acct', status: 200, contentHash: '1'.repeat(64), observedAt: at },
                }),
            ),
          ),
          Effect.provideService(
            CycleStore,
            makeCycleStore(() => [f.baseCycle, admissionCycle]),
          ),
          Effect.provide(
            makeExecutionStores(
              (at) => Effect.succeed(makeReconciliationAt(at)),
              () => undefined,
            )(() => currentAt),
          ),
          Effect.provide(makeUnusedJevServices()),
          withFixtureIntentStore({}),
          withFixtureMutationStore({}),
          Effect.provideService(JevPositionStore, {
            read: () => Effect.die(new Error('unexpected JevPositionStore.read')),
          }),
          Effect.provide(TestClock.layer()),
        ),
      )
    } finally {
      passSpy.mockRestore()
    }
  })

  test('executeBoundExecutionCycle refreshes a stale preflight once at maximumHoldExitAt instead of waiting 5s', async () => {
    const f = makeHeldFixture(entryFillAt)
    const nowAt = f.maximumHoldExitAt
    const staleAt = utcInstantFromEpochMillis(Date.parse(nowAt) - 65_000)
    const policyHash = Result.getOrThrow(canonicalHashV1Result(policy))
    const staleRecon = makeReconciliationAt(staleAt, {
      positions: [makePosition(staleAt)],
      orders: [f.entryOrder, f.stopOrder, f.targetOrder].map((order) => ({ ...order, observedAt: staleAt })),
    })
    const freshRecon = makeReconciliationAt(nowAt, {
      positions: [makePosition(nowAt)],
      orders: [f.entryOrder, f.stopOrder, f.targetOrder].map((order) => ({ ...order, observedAt: nowAt })),
    })
    const executionSession = Result.getOrThrow(
      bindCycleExecutionSession({
        cycle: f.baseCycle,
        executionSessionDate: f.baseCycle.identity.executionSessionDate,
        calendar: f.native.snapshot.manifest.calendar,
        executionModel: f.native.protocol.executionModel,
        planningBrokerState: {
          observedAt: entryFillAt,
          contentHash: freshRecon.brokerState.reconciliation.contentHash,
        },
      }),
    )
    const doc = {
      ...(f.document as Record<string, unknown>),
      mode: Authority.Execution,
      dispatchable: true,
      createdAt: entryFillAt,
      submissionCutoffAt: f.baseCycle.window.submissionCutoffAt,
      expiresAt: f.baseCycle.window.submissionCutoffAt,
      targetPlan: {
        status: TargetPlanStatus.Planned,
        targets: [],
        intentTargets: [],
      },
      bindings: {
        accountId,
        cycleId: f.baseCycle.identity.cycleId,
        qualificationRunId: f.baseCycle.identity.qualificationRunId,
        snapshotId: f.baseCycle.bindings.snapshotId,
        snapshotContentHash: 'c'.repeat(64),
        snapshotFinalizedAt: entryFillAt,
        authorityGenerationHash: generationHash,
        strategyProtocolHash: f.baseCycle.identity.strategyProtocolHash,
        strategyDecisionHash: f.entryDecisionHash,
        policyHash,
      },
      executionSession,
    } as never

    const runScenario = async (refreshReturnsStale: boolean) => {
      let refreshes = 0
      let cancelCalls = 0
      const program = makeTestProgram({
        cancelProtectionOrder: () =>
          Effect.sync(() => {
            cancelCalls += 1
            return {
              _tag: 'Accepted' as const,
              phase: 'Fresh' as const,
              receipt: {
                command: {
                  intentId: f.protectionIntent.intentId,
                  accountId,
                  brokerOrderId: f.targetOrder.brokerOrderId,
                  requestedAt: nowAt,
                },
                requestHash: 'a'.repeat(64),
                evidence: {
                  requestId: 'fresh-cancel',
                  status: 204,
                  contentHash: 'b'.repeat(64),
                  observedAt: nowAt,
                },
              },
            }
          }),
      })
      const outcome = await Effect.runPromise(
        TestClock.setTime(Date.parse(nowAt)).pipe(
          Effect.andThen(
            boundExecution.executeBoundExecutionCycle(
              makeDriverInput(noMarketData),
              makePreparation(),
              policy,
              f.baseCycle,
              doc,
              {
                read: Effect.succeed(staleRecon),
                refresh: Effect.sync(() => {
                  refreshes += 1
                  return refreshReturnsStale ? staleRecon : freshRecon
                }),
              },
              { _tag: 'Mutation', executionProgram: program },
            ),
          ),
          withFixtureIntentStore({
            read: (id) =>
              Effect.succeed(Option.some(id === f.protectionIntent.intentId ? f.storedProtection : f.storedEntry)),
            protectionForCycle: () => Effect.succeed([f.storedProtection]),
          }),
          withFixtureMutationStore({
            latest: (id, op) =>
              Effect.succeed(
                op === MutationOperation.Submit
                  ? id === f.entryIntent.intentId
                    ? { ...f.submitEvent, intentId: f.entryIntent.intentId, brokerOrderId: f.entryOrder.brokerOrderId }
                    : f.submitEvent
                  : undefined,
              ),
          }),
          Effect.provideService(JevPositionStore, {
            read: ({ brokerState }) =>
              Effect.succeed(
                f.makePortfolio(brokerState.reconciliation.reconciledAt === nowAt ? freshRecon : staleRecon, {
                  armed: true,
                }),
              ),
          }),
          Effect.provideService(
            BrokerRead,
            makeBrokerReadFor(
              () => nowAt,
              () => Effect.die(new Error('unexpected BrokerRead')),
            ),
          ),
          Effect.provideService(
            CycleStore,
            makeCycleStore(() => [f.baseCycle]),
          ),
          Effect.provide(
            makeExecutionStores(
              () => Effect.die(new Error('unexpected reconcile')),
              () => undefined,
            )(() => nowAt),
          ),
          Effect.provide(makeUnusedJevServices()),
          Effect.provide(TestClock.layer()),
        ),
      )
      return { outcome, refreshes, cancelCalls }
    }

    const recovered = await runScenario(false)
    expect(recovered.refreshes).toBe(1)
    expect(recovered.cancelCalls).toBe(1)
    expect(recovered.outcome).toMatchObject({
      _tag: 'PostMutationReconciliation',
      protectionReleaseCycleId: f.baseCycle.identity.cycleId,
    })

    const stillStale = await runScenario(true)
    expect(stillStale.refreshes).toBe(1)
    expect(stillStale.cancelCalls).toBe(0)
    expect(stillStale.outcome).toMatchObject({
      _tag: 'Wait',
      waitReason: 'JEV_POSITION_AWAITING_RECONCILIATION',
    })
  })

  test('executeBoundExecutionCycle refreshes broker facts once on unconfirmed executable-side stop-limit gap-through', async () => {
    const f = makeHeldFixture(entryFillAt)
    const nowAt = utcInstantFromEpochMillis(Date.parse(entryFillAt) + 60_000)
    const stopPriceMicros = BigInt(f.plan.levels.stopPriceMicros)
    const stopLimitMicros = BigInt(f.plan.levels.stopLimitPriceMicros)
    const stopPrice = Number(stopPriceMicros) / 1_000_000
    const stopLimitPrice = Number(stopLimitMicros) / 1_000_000
    const policyHash = Result.getOrThrow(canonicalHashV1Result(policy))
    const makePosAt = (observedAt: string, markMicros: bigint, quantityAtoms = qtyAtoms): Position => {
      const base = makePosition(observedAt, entrySymbol, quantityAtoms)
      const qty = BigInt(base.quantityAtoms)
      const costBasis = (qty * BigInt(base.averageEntryPriceMicros)) / 1_000_000_000n
      const value = (qty * markMicros) / 1_000_000_000n
      return {
        ...base,
        costBasisMicros: costBasis.toString(),
        marketPriceMicros: markMicros.toString(),
        marketValueMicros: value.toString(),
        unrealizedPnlMicros: (value - costBasis).toString(),
      }
    }
    const safeMark = stopPriceMicros + 500_000n
    const gappedMark = stopLimitMicros - 500_000n
    const preGapRecon = makeReconciliationAt(nowAt, {
      positions: [makePosAt(nowAt, safeMark)],
      orders: [f.entryOrder, f.stopOrder, f.targetOrder].map((order) => ({ ...order, observedAt: nowAt })),
    })
    const postGapRecon = makeReconciliationAt(nowAt, {
      positions: [makePosAt(nowAt, gappedMark)],
      orders: [f.entryOrder, f.stopOrder, f.targetOrder].map((order) => ({ ...order, observedAt: nowAt })),
    })
    const partialStopOrder: Order = {
      ...f.stopOrder,
      parentBrokerOrderId: f.targetOrder.brokerOrderId,
      status: OrderStatus.PartiallyFilled,
      filledQuantityAtoms: '1000000000',
      observedAt: nowAt,
    }
    const postGapPartialStopRecon = makeReconciliationAt(nowAt, {
      positions: [makePosAt(nowAt, gappedMark, '4000000000')],
      orders: [f.entryOrder, partialStopOrder, f.targetOrder].map((order) => ({ ...order, observedAt: nowAt })),
    })
    const executionSession = Result.getOrThrow(
      bindCycleExecutionSession({
        cycle: f.baseCycle,
        executionSessionDate: f.baseCycle.identity.executionSessionDate,
        calendar: f.native.snapshot.manifest.calendar,
        executionModel: f.native.protocol.executionModel,
        planningBrokerState: {
          observedAt: entryFillAt,
          contentHash: preGapRecon.brokerState.reconciliation.contentHash,
        },
      }),
    )
    const doc = {
      ...(f.document as Record<string, unknown>),
      mode: Authority.Execution,
      dispatchable: true,
      createdAt: entryFillAt,
      submissionCutoffAt: f.baseCycle.window.submissionCutoffAt,
      expiresAt: f.baseCycle.window.submissionCutoffAt,
      targetPlan: {
        status: TargetPlanStatus.Planned,
        targets: [],
        intentTargets: [],
      },
      bindings: {
        accountId,
        cycleId: f.baseCycle.identity.cycleId,
        qualificationRunId: f.baseCycle.identity.qualificationRunId,
        snapshotId: f.baseCycle.bindings.snapshotId,
        snapshotContentHash: 'c'.repeat(64),
        snapshotFinalizedAt: entryFillAt,
        authorityGenerationHash: generationHash,
        strategyProtocolHash: f.baseCycle.identity.strategyProtocolHash,
        strategyDecisionHash: f.entryDecisionHash,
        policyHash,
      },
      executionSession,
    } as never

    const makeQuoteMarket = (
      bidPrice: number,
      askPrice: number,
      bidSize: number,
      askSize: number,
    ): IntradayMarketDataService => ({
      check: Effect.void,
      verifyReference: () => Effect.die(new Error('unexpected verifyReference')),
      loadSnapshot: (query) =>
        Effect.sync(() => {
          const raw = makeIntradayMomentumTestSnapshot(
            f.native.protocol,
            { ...query, archiveWatermarks: [] },
            { [entrySymbol]: -0.02 },
          )
          return streamingFixtureFromRaw(
            {
              ...raw,
              quotes: raw.quotes.map((quote) => ({
                ...quote,
                feed: 'iex' as const,
                bidPrice,
                askPrice,
                bidSize,
                askSize,
                eventAt: nowAt,
                ingestedAt: nowAt,
              })),
            },
            query,
          ).snapshot
        }),
    })

    const runCase = async (params: {
      readonly quoteMarket: IntradayMarketDataService
      readonly refreshedRecon: ReconciliationPassResult
    }) => {
      let refreshes = 0
      const canceledIds: string[] = []
      const program = makeTestProgram({
        cancelProtectionOrder: (_intentId, brokerOrderId) =>
          Effect.sync(() => {
            canceledIds.push(brokerOrderId)
            return {
              _tag: 'Accepted' as const,
              phase: 'Fresh' as const,
              receipt: {
                command: {
                  intentId: f.protectionIntent.intentId,
                  accountId,
                  brokerOrderId,
                  requestedAt: nowAt,
                },
                requestHash: 'a'.repeat(64),
                evidence: {
                  requestId: 'gap-cancel',
                  status: 204,
                  contentHash: 'b'.repeat(64),
                  observedAt: nowAt,
                },
              },
            }
          }),
      })
      const makePort = (recon: ReconciliationPassResult) => {
        const base = f.makePortfolio(recon, {
          armed: true,
          ...(recon === postGapPartialStopRecon ? { disposalQty: '1000000000' } : {}),
        })
        const hash = Result.getOrThrow(reconciledStateHash(recon.brokerState))
        const decoded = Result.getOrThrow(
          decodeJevPortfolio({
            ...base,
            brokerState: {
              ...recon.brokerState,
              reconciliation: {
                ...recon.brokerState.reconciliation,
                expectedHash: hash,
                observedHash: hash,
              },
            },
          }),
        )
        if (decoded.purpose !== JevPurpose.Manage) throw new Error('expected managed portfolio')
        return decoded
      }
      const outcome = await Effect.runPromise(
        TestClock.setTime(Date.parse(nowAt)).pipe(
          Effect.andThen(
            boundExecution.executeBoundExecutionCycle(
              makeDriverInput(params.quoteMarket),
              makePreparation(),
              policy,
              f.baseCycle,
              doc,
              {
                read: Effect.succeed(preGapRecon),
                refresh: Effect.sync(() => {
                  refreshes += 1
                  return params.refreshedRecon
                }),
              },
              { _tag: 'Mutation', executionProgram: program },
            ),
          ),
          withFixtureIntentStore({
            read: (id) =>
              Effect.succeed(Option.some(id === f.protectionIntent.intentId ? f.storedProtection : f.storedEntry)),
            protectionForCycle: () => Effect.succeed([f.storedProtection]),
          }),
          withFixtureMutationStore({
            latest: (id, op) =>
              Effect.succeed(
                op === MutationOperation.Submit
                  ? id === f.entryIntent.intentId
                    ? { ...f.submitEvent, intentId: f.entryIntent.intentId, brokerOrderId: f.entryOrder.brokerOrderId }
                    : f.submitEvent
                  : undefined,
              ),
          }),
          Effect.provideService(JevPositionStore, {
            read: ({ brokerState }) =>
              Effect.succeed(
                makePort(brokerState === params.refreshedRecon.brokerState ? params.refreshedRecon : preGapRecon),
              ),
          }),
          Effect.provideService(
            BrokerRead,
            makeBrokerReadFor(
              () => nowAt,
              () => Effect.die(new Error('unexpected BrokerRead')),
            ),
          ),
          Effect.provideService(
            CycleStore,
            makeCycleStore(() => [f.baseCycle]),
          ),
          Effect.provide(
            makeExecutionStores(
              () => Effect.die(new Error('unexpected reconcile')),
              () => undefined,
            )(() => nowAt),
          ),
          Effect.provide(makeUnusedJevServices()),
          Effect.provide(TestClock.layer()),
        ),
      )
      return { outcome, refreshes, canceledIds }
    }

    // 1. Gap-through past stopLimit with stale pre-gap mark refreshes once; post-gap broker mark confirms and cancels.
    const confirmedGap = await runCase({
      quoteMarket: makeQuoteMarket(stopLimitPrice - 0.5, stopPrice + 1.0, 200, 0),
      refreshedRecon: postGapRecon,
    })
    expect(confirmedGap.refreshes).toBe(1)
    expect(confirmedGap.canceledIds).toEqual([f.targetOrder.brokerOrderId])
    expect(confirmedGap.outcome).toMatchObject({
      _tag: 'PostMutationReconciliation',
      protectionReleaseCycleId: f.baseCycle.identity.cycleId,
    })

    // 2. Gap-through refresh discovers a partially filled STOP_LIMIT -> cancels the STOP_LIMIT leg directly.
    const partialGap = await runCase({
      quoteMarket: makeQuoteMarket(stopLimitPrice - 0.5, stopPrice + 1.0, 200, 0),
      refreshedRecon: postGapPartialStopRecon,
    })
    expect(partialGap.refreshes).toBe(1)
    expect(partialGap.canceledIds).toEqual([f.stopOrder.brokerOrderId])

    // 3. Adverse negative control: noisy IEX-only spike refreshes once; safe broker mark holds with zero cancels.
    const noisySpike = await runCase({
      quoteMarket: makeQuoteMarket(stopLimitPrice - 0.5, stopPrice + 1.0, 200, 0),
      refreshedRecon: preGapRecon,
    })
    expect(noisySpike.refreshes).toBe(1)
    expect(noisySpike.canceledIds).toEqual([])
    expect(noisySpike.outcome).toMatchObject({ _tag: 'Wait', waitReason: 'JEV_POSITION_HELD' })

    // 4. Non-gap negative control: executable side crosses stopPrice but stays above stopLimit -> zero refreshes.
    expect(stopLimitPrice).toBeLessThan(stopPrice)
    const betweenStopAndLimit = Math.round(((stopPrice + stopLimitPrice) / 2) * 100) / 100
    expect(betweenStopAndLimit).toBeGreaterThan(stopLimitPrice)
    expect(betweenStopAndLimit).toBeLessThan(stopPrice)
    const nonGap = await runCase({
      quoteMarket: makeQuoteMarket(betweenStopAndLimit, stopPrice + 0.5, 200, 100),
      refreshedRecon: postGapRecon,
    })
    expect(nonGap.refreshes).toBe(0)
    expect(nonGap.canceledIds).toEqual([])
    expect(nonGap.outcome).toMatchObject({ _tag: 'Wait', waitReason: 'JEV_POSITION_HELD' })
  })

  test('executeBoundExecutionCycle preserves exit priority on unconfirmed stop-limit gap coinciding with P2_EXIT and awaits on inexact refresh', async () => {
    const f = makeHeldFixture(entryFillAt)
    const session = regularEquitySessions(f.native.snapshot.manifest.calendar).find(
      (entry) => entry.date === f.baseCycle.identity.executionSessionDate,
    )!
    const nowAt = utcInstantFromEpochMillis(Date.parse(session.openAt) + 330 * 60_000 + 32_000)
    const p2EntryAt = utcInstantFromEpochMillis(Date.parse(nowAt) - 5 * 60_000)
    const stopPriceMicros = BigInt(f.plan.levels.stopPriceMicros)
    const stopLimitMicros = BigInt(f.plan.levels.stopLimitPriceMicros)
    const stopPrice = Number(stopPriceMicros) / 1_000_000
    const stopLimitPrice = Number(stopLimitMicros) / 1_000_000
    const policyHash = Result.getOrThrow(canonicalHashV1Result(policy))
    const p2Plan = {
      ...f.plan,
      levels: {
        ...f.plan.levels,
        maximumHoldingMinutes: defaultXenonIntradayCorePolicy.p2MidHoldMinutes,
        source: {
          setup: 'XENON_V2D' as const,
          tag: 'P2_MID_SEMI' as const,
          targetBasis: 'PROTECTIVE_BRACKET' as const,
        },
      },
    }
    const p2Protocol = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV59Document))
    const p2Strategy = makeJevStrategyRuntime(p2Protocol, strategy.provenance)
    const makePosAt = (observedAt: string, markMicros: bigint, quantityAtoms = qtyAtoms): Position => {
      const base = makePosition(observedAt, entrySymbol, quantityAtoms)
      const qty = BigInt(base.quantityAtoms)
      const costBasis = (qty * BigInt(base.averageEntryPriceMicros)) / 1_000_000_000n
      const value = (qty * markMicros) / 1_000_000_000n
      return {
        ...base,
        costBasisMicros: costBasis.toString(),
        marketPriceMicros: markMicros.toString(),
        marketValueMicros: value.toString(),
        unrealizedPnlMicros: (value - costBasis).toString(),
      }
    }
    const safeMark = stopPriceMicros + 500_000n
    const gappedMark = stopLimitMicros - 500_000n
    const preGapRecon = makeReconciliationAt(nowAt, {
      positions: [makePosAt(nowAt, safeMark)],
      orders: [f.entryOrder, f.stopOrder, f.targetOrder].map((order) => ({ ...order, observedAt: nowAt })),
    })
    const postGapRecon = makeReconciliationAt(nowAt, {
      positions: [makePosAt(nowAt, gappedMark)],
      orders: [f.entryOrder, f.stopOrder, f.targetOrder].map((order) => ({ ...order, observedAt: nowAt })),
    })
    const inexactRecon = makeReconciliationAt(nowAt, {
      positions: [makePosAt(nowAt, safeMark)],
      orders: [f.entryOrder, f.stopOrder, f.targetOrder].map((order) => ({ ...order, observedAt: nowAt })),
      accountingExact: false,
    })
    const p2ProtocolHash = Result.getOrThrow(makeStrategyProtocolHashResult(p2Strategy.provenance.strategy))
    const { cycleId: _baseCycleId, ...baseIdentityMaterial } = f.baseCycle.identity
    const p2ExecutionPolicy = Result.getOrThrow(makeCycleExecutionPolicyFromModel(p2Protocol.executionModel))
    const p2IdentityMaterial = {
      ...baseIdentityMaterial,
      strategyProtocolHash: p2ProtocolHash,
      executionPolicy: p2ExecutionPolicy,
    }
    const p2CycleId = Result.getOrThrow(canonicalHashV1Result(p2IdentityMaterial))
    const p2Cycle = Schema.decodeUnknownSync(
      AutonomousCycleSchema,
      strictParseOptions,
    )({
      ...f.baseCycle,
      identity: {
        ...p2IdentityMaterial,
        cycleId: p2CycleId,
      },
      window: {
        ...f.baseCycle.window,
        submissionOpenAt: utcInstantFromEpochMillis(
          Date.parse(f.baseCycle.window.executionOpenAt) + p2ExecutionPolicy.warmupAfterOpenMs,
        ),
        submissionCutoffAt: utcInstantFromEpochMillis(
          Date.parse(f.baseCycle.window.executionCloseAt) - p2ExecutionPolicy.submissionCutoffBeforeCloseMs,
        ),
      },
    })
    const executionSession = Result.getOrThrow(
      bindCycleExecutionSession({
        cycle: p2Cycle,
        executionSessionDate: p2Cycle.identity.executionSessionDate,
        calendar: f.native.snapshot.manifest.calendar,
        executionModel: p2Protocol.executionModel,
        planningBrokerState: {
          observedAt: p2EntryAt,
          contentHash: preGapRecon.brokerState.reconciliation.contentHash,
        },
      }),
    )
    const p2ExitPolicy = {
      ...(f.document as { readonly strategyDecision: { readonly exitPolicy: Record<string, unknown> } })
        .strategyDecision.exitPolicy,
      maximumHoldingMinutes: p2Plan.levels.maximumHoldingMinutes,
      plans: { [entrySymbol]: p2Plan },
    }
    const doc = {
      ...(f.document as Record<string, unknown>),
      strategyDecision: {
        ...(f.document as { readonly strategyDecision: Record<string, unknown> }).strategyDecision,
        exitPolicy: p2ExitPolicy,
      },
      mode: Authority.Execution,
      dispatchable: true,
      createdAt: p2EntryAt,
      submissionCutoffAt: p2Cycle.window.submissionCutoffAt,
      expiresAt: p2Cycle.window.submissionCutoffAt,
      targetPlan: {
        status: TargetPlanStatus.Planned,
        targets: [],
        intentTargets: [],
      },
      bindings: {
        accountId,
        cycleId: p2Cycle.identity.cycleId,
        qualificationRunId: p2Cycle.identity.qualificationRunId,
        snapshotId: p2Cycle.bindings.snapshotId,
        snapshotContentHash: 'c'.repeat(64),
        snapshotFinalizedAt: p2EntryAt,
        authorityGenerationHash: generationHash,
        strategyProtocolHash: p2Cycle.identity.strategyProtocolHash,
        strategyDecisionHash: f.entryDecisionHash,
        policyHash,
      },
      executionSession,
    } as never
    const quoteMarket: IntradayMarketDataService = {
      check: Effect.void,
      verifyReference: () => Effect.die(new Error('unexpected verifyReference')),
      loadSnapshot: (query) =>
        Effect.sync(() => {
          const raw = makeIntradayMomentumTestSnapshot(
            p2Protocol,
            { ...query, archiveWatermarks: [] },
            { [entrySymbol]: -0.02 },
          )
          return streamingFixtureFromRaw(
            {
              ...raw,
              quotes: raw.quotes.map((quote) => ({
                ...quote,
                feed: 'iex' as const,
                bidPrice: stopLimitPrice - 0.5,
                askPrice: stopPrice + 1.0,
                bidSize: 200,
                askSize: 0,
                eventAt: nowAt,
                ingestedAt: nowAt,
              })),
            },
            query,
          ).snapshot
        }),
    }
    const p2Prep: ObserveStartupPreparation = {
      ...makePreparation(),
      executionModel: p2Protocol.executionModel,
    }
    const runCase = async (refreshedRecon: ReconciliationPassResult, advanceOnRefreshMs = 0) => {
      let refreshes = 0
      const canceledReasons: (string | undefined)[] = []
      const program = makeTestProgram({
        cancelProtectionOrder: (_intentId, brokerOrderId, exitTarget) =>
          Effect.sync(() => {
            canceledReasons.push(exitTarget?.reason)
            return {
              _tag: 'Accepted' as const,
              phase: 'Fresh' as const,
              receipt: {
                command: {
                  intentId: f.protectionIntent.intentId,
                  accountId,
                  brokerOrderId,
                  requestedAt: nowAt,
                },
                requestHash: 'a'.repeat(64),
                evidence: {
                  requestId: 'p2-gap-cancel',
                  status: 204,
                  contentHash: 'b'.repeat(64),
                  observedAt: nowAt,
                },
              },
            }
          }),
      })
      const makePort = (recon: ReconciliationPassResult) => {
        const base = f.makePortfolio(recon, { armed: true })
        const hash = Result.getOrThrow(reconciledStateHash(recon.brokerState))
        const decoded = Result.getOrThrow(
          decodeJevPortfolio({
            ...base,
            exitPolicy: p2ExitPolicy,
            entryFills: base.entryFills.map((fill) => ({ ...fill, occurredAt: p2EntryAt })),
            brokerState: {
              ...recon.brokerState,
              reconciliation: {
                ...recon.brokerState.reconciliation,
                expectedHash: hash,
                observedHash: hash,
              },
            },
          }),
        )
        if (decoded.purpose !== JevPurpose.Manage) throw new Error('expected managed portfolio')
        return decoded
      }
      const outcome = await Effect.runPromise(
        TestClock.setTime(Date.parse(nowAt)).pipe(
          Effect.andThen(
            boundExecution.executeBoundExecutionCycle(
              { ...makeDriverInput(quoteMarket), strategy: p2Strategy },
              p2Prep,
              policy,
              p2Cycle,
              doc,
              {
                read: Effect.succeed(preGapRecon),
                refresh: Effect.gen(function* () {
                  refreshes += 1
                  if (advanceOnRefreshMs > 0) {
                    yield* TestClock.adjust(advanceOnRefreshMs)
                  }
                  return refreshedRecon
                }),
              },
              { _tag: 'Mutation', executionProgram: program },
            ),
          ),
          withFixtureIntentStore({
            read: (id) =>
              Effect.succeed(Option.some(id === f.protectionIntent.intentId ? f.storedProtection : f.storedEntry)),
            protectionForCycle: () => Effect.succeed([f.storedProtection]),
          }),
          withFixtureMutationStore({
            latest: (id, op) =>
              Effect.succeed(
                op === MutationOperation.Submit
                  ? id === f.entryIntent.intentId
                    ? { ...f.submitEvent, intentId: f.entryIntent.intentId, brokerOrderId: f.entryOrder.brokerOrderId }
                    : f.submitEvent
                  : undefined,
              ),
          }),
          Effect.provideService(JevPositionStore, {
            read: ({ brokerState }) =>
              Effect.succeed(makePort(brokerState === refreshedRecon.brokerState ? refreshedRecon : preGapRecon)),
          }),
          Effect.provideService(
            BrokerRead,
            makeBrokerReadFor(
              () => nowAt,
              () => Effect.die(new Error('unexpected BrokerRead')),
            ),
          ),
          Effect.provideService(
            CycleStore,
            makeCycleStore(() => [p2Cycle]),
          ),
          Effect.provide(
            makeExecutionStores(
              () => Effect.die(new Error('unexpected reconcile')),
              () => undefined,
            )(() => nowAt),
          ),
          Effect.provide(makeUnusedJevServices()),
          Effect.provide(TestClock.layer()),
        ),
      )
      return { outcome, refreshes, canceledReasons }
    }

    // 1. Confirmed gap after 1x refresh -> ProtectiveStop wins over P2_EXIT.
    const confirmed = await runCase(postGapRecon)
    expect(confirmed.refreshes).toBe(1)
    expect(confirmed.canceledReasons).toEqual([JevExitReason.ProtectiveStop])
    expect(confirmed.outcome).toMatchObject({ _tag: 'PostMutationReconciliation' })

    // 2. Noisy IEX spike (broker mark still safe after 1x refresh) -> falls through to P2_EXIT, never JEV_POSITION_HELD.
    const noisy = await runCase(preGapRecon)
    expect(noisy.refreshes).toBe(1)
    expect(noisy.canceledReasons).toEqual([JevExitReason.XenonPhaseClose])
    expect(noisy.outcome).toMatchObject({ _tag: 'PostMutationReconciliation' })

    // 3. Inexact refresh after gap signal -> fails closed with JEV_POSITION_AWAITING_RECONCILIATION, never JEV_POSITION_HELD.
    const inexact = await runCase(inexactRecon)
    expect(inexact.refreshes).toBe(1)
    expect(inexact.canceledReasons).toEqual([])
    expect(inexact.outcome).toMatchObject({ _tag: 'Wait', waitReason: 'JEV_POSITION_AWAITING_RECONCILIATION' })
  })

  test('executeBoundExecutionCycle never demotes overdue MaximumHold to JEV_POSITION_HELD when gap refresh crosses exit window', async () => {
    const f = makeHeldFixture(entryFillAt)
    const exitWindowMs = Date.parse(f.maximumHoldExitAt)
    const startAt = utcInstantFromEpochMillis(exitWindowMs - 5)
    const afterRefreshAt = utcInstantFromEpochMillis(exitWindowMs + 10)
    const stopPriceMicros = BigInt(f.plan.levels.stopPriceMicros)
    const stopLimitMicros = BigInt(f.plan.levels.stopLimitPriceMicros)
    const stopPrice = Number(stopPriceMicros) / 1_000_000
    const stopLimitPrice = Number(stopLimitMicros) / 1_000_000
    const policyHash = Result.getOrThrow(canonicalHashV1Result(policy))
    const makePosAt = (observedAt: string, markMicros: bigint): Position => {
      const base = makePosition(observedAt, entrySymbol, qtyAtoms)
      const qty = BigInt(base.quantityAtoms)
      const costBasis = (qty * BigInt(base.averageEntryPriceMicros)) / 1_000_000_000n
      const value = (qty * markMicros) / 1_000_000_000n
      return {
        ...base,
        costBasisMicros: costBasis.toString(),
        marketPriceMicros: markMicros.toString(),
        marketValueMicros: value.toString(),
        unrealizedPnlMicros: (value - costBasis).toString(),
      }
    }
    const safeMark = stopPriceMicros + 500_000n
    const preGapRecon = makeReconciliationAt(startAt, {
      positions: [makePosAt(startAt, safeMark)],
      orders: [f.entryOrder, f.stopOrder, f.targetOrder].map((order) => ({ ...order, observedAt: startAt })),
    })
    const refreshedSafeRecon = makeReconciliationAt(afterRefreshAt, {
      positions: [makePosAt(afterRefreshAt, safeMark)],
      orders: [f.entryOrder, f.stopOrder, f.targetOrder].map((order) => ({ ...order, observedAt: afterRefreshAt })),
    })
    const refreshedInexactRecon = makeReconciliationAt(afterRefreshAt, {
      positions: [makePosAt(afterRefreshAt, safeMark)],
      orders: [f.entryOrder, f.stopOrder, f.targetOrder].map((order) => ({ ...order, observedAt: afterRefreshAt })),
      accountingExact: false,
    })
    const executionSession = Result.getOrThrow(
      bindCycleExecutionSession({
        cycle: f.baseCycle,
        executionSessionDate: f.baseCycle.identity.executionSessionDate,
        calendar: f.native.snapshot.manifest.calendar,
        executionModel: f.native.protocol.executionModel,
        planningBrokerState: {
          observedAt: entryFillAt,
          contentHash: preGapRecon.brokerState.reconciliation.contentHash,
        },
      }),
    )
    const doc = {
      ...(f.document as Record<string, unknown>),
      mode: Authority.Execution,
      dispatchable: true,
      createdAt: entryFillAt,
      submissionCutoffAt: f.baseCycle.window.submissionCutoffAt,
      expiresAt: f.baseCycle.window.submissionCutoffAt,
      targetPlan: { status: TargetPlanStatus.Planned, targets: [], intentTargets: [] },
      bindings: {
        accountId,
        cycleId: f.baseCycle.identity.cycleId,
        qualificationRunId: f.baseCycle.identity.qualificationRunId,
        snapshotId: f.baseCycle.bindings.snapshotId,
        snapshotContentHash: 'c'.repeat(64),
        snapshotFinalizedAt: entryFillAt,
        authorityGenerationHash: generationHash,
        strategyProtocolHash: f.baseCycle.identity.strategyProtocolHash,
        strategyDecisionHash: f.entryDecisionHash,
        policyHash,
      },
      executionSession,
    } as never
    const quoteMarket: IntradayMarketDataService = {
      check: Effect.void,
      verifyReference: () => Effect.die(new Error('unexpected verifyReference')),
      loadSnapshot: (query) =>
        Effect.sync(() => {
          const raw = makeIntradayMomentumTestSnapshot(
            f.native.protocol,
            { ...query, archiveWatermarks: [] },
            { [entrySymbol]: -0.02 },
          )
          return streamingFixtureFromRaw(
            {
              ...raw,
              quotes: raw.quotes.map((quote) => ({
                ...quote,
                feed: 'iex' as const,
                bidPrice: stopLimitPrice - 0.5,
                askPrice: stopPrice + 1.0,
                bidSize: 200,
                askSize: 0,
                eventAt: startAt,
                ingestedAt: startAt,
              })),
            },
            query,
          ).snapshot
        }),
    }
    const runCase = async (refreshedRecon: ReconciliationPassResult) => {
      let refreshes = 0
      const canceledReasons: (string | undefined)[] = []
      const program = makeTestProgram({
        cancelProtectionOrder: (_intentId, brokerOrderId, exitTarget) =>
          Effect.sync(() => {
            canceledReasons.push(exitTarget?.reason)
            return {
              _tag: 'Accepted' as const,
              phase: 'Fresh' as const,
              receipt: {
                command: {
                  intentId: f.protectionIntent.intentId,
                  accountId,
                  brokerOrderId,
                  requestedAt: afterRefreshAt,
                },
                requestHash: 'a'.repeat(64),
                evidence: {
                  requestId: 'maxhold-gap-cancel',
                  status: 204,
                  contentHash: 'b'.repeat(64),
                  observedAt: afterRefreshAt,
                },
              },
            }
          }),
      })
      const makePort = (recon: ReconciliationPassResult) => {
        const base = f.makePortfolio(recon, { armed: true })
        const hash = Result.getOrThrow(reconciledStateHash(recon.brokerState))
        const decoded = Result.getOrThrow(
          decodeJevPortfolio({
            ...base,
            brokerState: {
              ...recon.brokerState,
              reconciliation: { ...recon.brokerState.reconciliation, expectedHash: hash, observedHash: hash },
            },
          }),
        )
        if (decoded.purpose !== JevPurpose.Manage) throw new Error('expected managed portfolio')
        return decoded
      }
      const outcome = await Effect.runPromise(
        TestClock.setTime(Date.parse(startAt)).pipe(
          Effect.andThen(
            boundExecution.executeBoundExecutionCycle(
              makeDriverInput(quoteMarket),
              makePreparation(),
              policy,
              f.baseCycle,
              doc,
              {
                read: Effect.succeed(preGapRecon),
                refresh: Effect.gen(function* () {
                  refreshes += 1
                  yield* TestClock.setTime(Date.parse(afterRefreshAt))
                  return refreshedRecon
                }),
              },
              { _tag: 'Mutation', executionProgram: program },
            ),
          ),
          withFixtureIntentStore({
            read: (id) =>
              Effect.succeed(Option.some(id === f.protectionIntent.intentId ? f.storedProtection : f.storedEntry)),
            protectionForCycle: () => Effect.succeed([f.storedProtection]),
          }),
          withFixtureMutationStore({
            latest: (id, op) =>
              Effect.succeed(
                op === MutationOperation.Submit
                  ? id === f.entryIntent.intentId
                    ? { ...f.submitEvent, intentId: f.entryIntent.intentId, brokerOrderId: f.entryOrder.brokerOrderId }
                    : f.submitEvent
                  : undefined,
              ),
          }),
          Effect.provideService(JevPositionStore, {
            read: ({ brokerState }) =>
              Effect.succeed(makePort(brokerState === refreshedRecon.brokerState ? refreshedRecon : preGapRecon)),
          }),
          Effect.provideService(
            BrokerRead,
            makeBrokerReadFor(
              () => afterRefreshAt,
              () => Effect.die(new Error('unexpected BrokerRead')),
            ),
          ),
          Effect.provideService(
            CycleStore,
            makeCycleStore(() => [f.baseCycle]),
          ),
          Effect.provide(
            makeExecutionStores(
              () => Effect.die(new Error('unexpected reconcile')),
              () => undefined,
            )(() => afterRefreshAt),
          ),
          Effect.provide(makeUnusedJevServices()),
          Effect.provide(TestClock.layer()),
        ),
      )
      return { outcome, refreshes, canceledReasons }
    }

    const exact = await runCase(refreshedSafeRecon)
    expect(exact.refreshes).toBe(1)
    expect(exact.canceledReasons).toEqual([JevExitReason.MaximumHold])
    expect(exact.outcome).toMatchObject({ _tag: 'PostMutationReconciliation' })

    const inexact = await runCase(refreshedInexactRecon)
    expect(inexact.refreshes).toBe(1)
    expect(inexact.canceledReasons).toEqual([])
    expect(inexact.outcome).toMatchObject({ _tag: 'Wait', waitReason: 'JEV_POSITION_AWAITING_RECONCILIATION' })
  })
})
