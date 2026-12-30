import { describe, expect, test } from 'bun:test'
import { Clock, Effect, Option, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { BrokerReadError, BrokerReadErrorKind } from '../broker/alpaca/failures'
import {
  BrokerRead,
  type BrokerReadShape,
  type ReadEvidence,
} from '../broker/alpaca/model'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import { BrokerEnvironment } from '../broker/identity'
import { AutonomousCycleSchema, CycleState } from '../cycle/model'
import { CycleDecisionBuildError } from '../cycle/runner/model'
import { CycleStore, type CycleStoreShape } from '../cycle/store/model'
import { DecisionConstruction } from '../decision-construction'
import {
  makeExecutionCycleClosure,
  type ExecutionCycleClosure,
  type ExecutionCycleClosureStoreShape,
} from '../db/execution-cycle-closure'
import { retryableOperationalError } from '../errors'
import { advanceExecutionOnce, type AdvanceOutcome } from '../execution/advance'
import {
  completeExecutionControllerTick,
  decideExecutionControllerActivation,
  type ExecutionControllerState,
} from '../execution/controller'
import { decideSharedMarketDataWake } from '../execution/controller-wake'
import {
  Authority,
  intentPlanSchemaVersion,
  IntentState,
  KillState,
  OrderSide,
  OrderStatus,
  OrderType,
  ReconciliationStatus,
  TerminalOutcome,
  TimeInForce,
  type AccountSnapshot,
  type Intent,
  type Order,
  type Position,
} from '../execution/contracts'
import { type ProtectionReleaseReference } from '../execution/events'
import { planExecutionIntent, type StoredIntent } from '../execution/intents/domain'
import { legacyCycleClosureSchemaVersion } from '../execution/legacy-wire'
import { MutationEventType, type MutationEvent } from '../execution/mutations/model'
import { WriterFence } from '../execution/writer-fence'
import { canonicalHashV1Result } from '../hash'
import { entryInferenceFixtureLayer } from '../jev/entry-inference.test-support'
import { decideJevExit, JevExitReason, jevMaximumHoldDueAt } from '../jev/exit'
import { nativeJevFixture } from '../jev/native.test-support'
import { decodeJevPortfolio, JevPositionStore, JevPurpose } from '../jev/portfolio'
import {
  IntradaySnapshotPurpose,
  type IntradayMarketDataService,
  type IntradaySnapshotRequest,
} from '../market-data/intraday/model'
import type { ReconciliationPassResult } from '../reconciler'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { BrokerMode, PolicySchema } from '../risk'
import { strictParseOptions } from '../schemas'
import { constructExecutionDecision, constructObserveShadowDecision } from '../shadow-decision'
import type { ExecutionDecisionDocument } from '../shadow-decision-contract'
import { makePersistenceDocumentFixture } from '../system-assessment/decision-persistence.test-support'
import {
  cycleStoreFixture,
  noProtection,
  withFixtureIntentStore,
  withFixtureMutationStore,
} from '../testing/execution-stores.test-support'
import { makeJevMarketTestSnapshot } from '../testing/jev-market-fixture'
import { fixtureProtocol, fixtureRuntime } from '../testing/runtime-fixtures'
import { fixtureStreamingReference, streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { currentUtcInstant } from '../time'
import { ensureExecutionCycleClosure } from './execution-cycle'
import { makeRecoveryFirstCycleDriver } from './recovery-driver'
import {
  evaluatedAt,
  makeExactReconciliationServices,
  sandboxExecutionProgram,
  withEmptyCandidateObservations,
  withExecutionStores,
  provideJevTestServices,
  cycle as harnessCycle,
  executionLifecycleFixture,
  fixtureRecoveryDriver,
} from './observe-composition-harness.test-support'
import { prepareObserveStartup } from './startup'

const decodeFixtureCycle = Schema.decodeUnknownSync(AutonomousCycleSchema, strictParseOptions)

const generationHash = 'b'.repeat(64)
const controllerKey = 'a'.repeat(64)
const planHash = 'c'.repeat(64)
const sourceRevision = 'd'.repeat(40)
const protectionIntentId = '8'.repeat(64)
const releaseProofId = '9'.repeat(64)

const baseNative = nativeJevFixture(JevPurpose.Entry, undefined, 'jev-native-test', fixtureRuntime.definition.parameters)

const makeControllerState = (): ExecutionControllerState =>
  Result.getOrThrow(
    decideExecutionControllerActivation(null, {
      schemaVersion: 'bayn.execution-controller-activation.v1',
      controllerKey,
      epoch: 1,
      firstSequence: 0,
      planHash,
      sourceRevision,
    }),
  ).state

const makeExactBrokerCut = (input: {
  readonly account: AccountSnapshot
  readonly positions: readonly Position[]
  readonly orders: readonly Order[]
  readonly accountingHash: string
  readonly observedAt: string
}) => {
  const stateHash = Result.getOrThrow(
    reconciledStateHash({
      account: input.account,
      positions: input.positions,
      positionsObservedAt: input.observedAt,
      orders: input.orders,
      ordersObservedAt: input.observedAt,
      accountingHash: input.accountingHash,
    }),
  )
  const material = {
    schemaVersion: 'bayn.paper-reconciliation.v1' as const,
    accountId: input.account.accountId,
    expectedHash: stateHash,
    observedHash: stateHash,
    status: ReconciliationStatus.Exact,
    discrepancies: [],
    reconciledAt: input.observedAt,
  }
  const reconciliationId = Result.getOrThrow(
    canonicalHashV1Result({ schemaVersion: 'bayn.paper-reconciliation-id.v1', material }),
  )
  const reconciliation = {
    ...material,
    reconciliationId,
    contentHash: Result.getOrThrow(canonicalHashV1Result({ ...material, reconciliationId })),
  }
  return {
    brokerState: {
      account: input.account,
      positions: input.positions,
      positionsObservedAt: input.observedAt,
      orders: input.orders,
      ordersObservedAt: input.observedAt,
      accountingHash: input.accountingHash,
      reconciliation,
      unknownOrderCount: 0 as const,
    },
    reconciliation,
    report: {
      reconciliation,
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
  }
}

const makeEvidence = (id: string, observedAt: string): ReadEvidence => ({
  requestId: `post-release-${id}`,
  status: 200,
  contentHash: Result.getOrThrow(canonicalHashV1Result({ id, observedAt })),
  observedAt,
})

import { ExecutionControllerOutcome } from '../execution/controller-status'
import { type JevManagedPortfolio } from '../jev/portfolio'

type ExecutionProgram = Extract<Parameters<typeof makeRecoveryFirstCycleDriver>[4], { readonly _tag: 'Mutation' }>['executionProgram']
type ExecutionStores = Parameters<typeof withExecutionStores>[0]

const toTickOutcome = (outcome: AdvanceOutcome) => ({
  _tag: outcome._tag as ExecutionControllerOutcome,
  receiptHash: outcome.receiptHash,
  nextDelayMs: outcome.nextDelayMs,
  ...(outcome.nextWakeAt === undefined ? {} : { nextWakeAt: outcome.nextWakeAt }),
})

const makeMarketData = (
  quoteMode: () => 'fresh' | 'stale',
  symbol: string,
): IntradayMarketDataService => ({
  check: Effect.void,
  verifyReference: fixtureStreamingReference,
  loadSnapshot: (query) =>
    Effect.suspend(() => {
      const mode = quoteMode()
      const observedAtMs = Date.parse(query.observedAt)
      const quoteEventAt =
        mode === 'stale'
          ? new Date(observedAtMs - 25_000).toISOString()
          : new Date(observedAtMs - 500).toISOString()
      const {
        candidateEvidencePolicy: _candidates,
        candidateSymbols: _candidateSymbols,
        benchmarkEvidencePolicy: _benchmarkPolicy,
        benchmarkSymbols: _benchmarkSymbols,
        ...baseQuery
      } = baseNative.query
      const snapshotQuery: IntradaySnapshotRequest = {
        ...baseQuery,
        ...query,
        archiveWatermarks: [],
        purpose: IntradaySnapshotPurpose.Liquidation,
        symbols: [symbol],
      }
      const raw = makeJevMarketTestSnapshot(fixtureProtocol, snapshotQuery)
      const adjusted = {
        ...raw,
        quotes: raw.quotes.map((quote) =>
          quote.symbol === symbol
            ? {
                ...quote,
                eventAt: quoteEventAt,
                ingestedAt: quoteEventAt,
                bidPrice: 99.99,
                askPrice: 100.01,
              }
            : quote,
        ),
      }
      return Effect.succeed(streamingFixtureFromRaw(adjusted, snapshotQuery).snapshot)
    }),
})

const prepareBoundPosition = async () => {
  const document = await Effect.runPromise(
    makePersistenceDocumentFixture('jev-native-test', 1, false, fixtureRuntime.definition.parameters),
  )
  if (document.strategyDecision?.schemaVersion !== 'bayn.jev-entry-target.v7') {
    throw new Error('Expected v7 Jev entry target document')
  }
  const intentTarget = document.targetPlan.intentTargets[0]
  const deltaRisk = document.deltaRisk[0]
  if (intentTarget === undefined || deltaRisk === undefined) {
    throw new Error('Expected bound entry intent target')
  }
  const policy = Schema.decodeUnknownSync(PolicySchema)({
    schemaVersion: 'bayn.execution-risk-policy.v4',
    accountId: document.bindings.accountId,
    brokerMode: BrokerMode.Execution,
    allowedSymbols: fixtureRuntime.definition.parameters.candidateSymbols,
    allowedOrderTypes: [OrderType.Limit],
    allowedTimeInForce: [TimeInForce.Day, TimeInForce.ImmediateOrCancel],
    maxOrderNotionalMicros: '100000000000',
    maxSymbolExposureMicros: '100000000000',
    maxGrossExposureMicros: '100000000000',
    maxNetExposureMicros: '100000000000',
    maxDailyTradedNotionalMicros: '200000000000',
    maxDailyLossMicros: '1000000000',
    maxDrawdownMicros: '1000000000',
    maxIntentAgeMs: 120_000,
    maxBrokerStateAgeMs: 120_000,
    maxMarketDataAgeMs: 120_000,
    maxAdverseSlippageBps: 100,
    maxOpenOrders: 3,
    decisionTtlMs: 120_000,
  })
  const entryIntent = await Effect.runPromise(
    planExecutionIntent(
      {
        schemaVersion: intentPlanSchemaVersion,
        ...intentTarget,
        limitPriceMicros: deltaRisk.limitPriceMicros,
        notionalLimitMicros: deltaRisk.notionalLimitMicros,
        ...(deltaRisk.protection === undefined ? {} : { protection: deltaRisk.protection }),
        ...(document.replanGenerationHash === undefined ? {} : { replanGenerationHash: document.replanGenerationHash }),
      },
      { authority: deltaRisk.facts!.state.authority },
    ),
  )
  expect(entryIntent.intentId).toBe(document.orderedIntentIds[0]!)
  const notionalMicros = deltaRisk.notionalLimitMicros
  const entryOrderId = 'entry-broker-order-1'
  const filledEntryOrder: Order = {
    schemaVersion: 'bayn.order.v3',
    accountId: document.bindings.accountId,
    brokerOrderId: entryOrderId,
    clientOrderId: entryIntent.clientOrderId,
    intentId: entryIntent.intentId,
    symbol: intentTarget.symbol,
    side: intentTarget.side,
    orderType: intentTarget.orderType,
    timeInForce: intentTarget.timeInForce,
    quantityAtoms: intentTarget.quantityAtoms,
    filledQuantityAtoms: intentTarget.quantityAtoms,
    limitPriceMicros: deltaRisk.limitPriceMicros,
    status: OrderStatus.Filled,
    observedAt: document.createdAt,
  }
  const avgPriceMicros = deltaRisk.limitPriceMicros
  const signedQtyAtoms =
    intentTarget.side === OrderSide.Sell ? `-${intentTarget.quantityAtoms}` : intentTarget.quantityAtoms
  const openPosition: Position = {
    schemaVersion: 'bayn.position.v2',
    accountId: document.bindings.accountId,
    symbol: intentTarget.symbol,
    quantityAtoms: signedQtyAtoms,
    averageEntryPriceMicros: avgPriceMicros,
    costBasisMicros: signedQtyAtoms.startsWith('-') ? `-${notionalMicros}` : notionalMicros,
    marketPriceMicros: avgPriceMicros,
    marketValueMicros: signedQtyAtoms.startsWith('-') ? `-${notionalMicros}` : notionalMicros,
    unrealizedPnlMicros: '0',
    observedAt: document.createdAt,
  }
  const boundCycle = decodeFixtureCycle({
    ...baseNative.draft,
    identity: {
      ...baseNative.draft.identity,
      accountId: document.bindings.accountId,
      executionSessionDate: document.executionSession!.executionSession.date,
      cycleId: document.bindings.cycleId,
      strategyName: 'jev',
      strategyProtocolHash: document.bindings.strategyProtocolHash,
    },
    window: baseNative.draft.window,
    state: CycleState.Active,
    bindings: {
      snapshotId: document.bindings.snapshotId,
      decisionHash: document.contentHash,
    },
    stateVersion: 2,
    createdAt: document.createdAt,
    updatedAt: document.createdAt,
  })
  const terminalEntryRecord: StoredIntent = {
    intent: {
      ...entryIntent,
      state: IntentState.Terminal,
      terminalOutcome: TerminalOutcome.Filled,
      riskDecisionId: deltaRisk.evaluation.decision.decisionId,
    },
    decision: deltaRisk.evaluation.decision,
    stateVersion: 3,
    updatedAt: document.createdAt,
  }
  const entryFill = {
    schemaVersion: 'bayn.fill.v2' as const,
    accountId: document.bindings.accountId,
    fillId: 'entry-fill-1',
    brokerOrderId: entryOrderId,
    clientOrderId: entryIntent.clientOrderId,
    intentId: entryIntent.intentId,
    symbol: intentTarget.symbol,
    side: intentTarget.side,
    quantityAtoms: intentTarget.quantityAtoms,
    priceAtoms: String(BigInt(avgPriceMicros) * 1000n),
    feeMicros: '0',
    occurredAt: document.createdAt,
  }
  const exitPlan = document.strategyDecision.exitPolicy.plans[intentTarget.symbol]!
  const holdDueAt = jevMaximumHoldDueAt(
    entryFill.occurredAt,
    exitPlan.levels.maximumHoldingMinutes ?? document.strategyDecision.exitPolicy.maximumHoldingMinutes,
  )!
  const accountingHash = Result.getOrThrow(canonicalHashV1Result({ entryFill }))
  return {
    document,
    policy,
    boundCycle,
    terminalEntryRecord,
    filledEntryOrder,
    openPosition,
    entryFill,
    exitPlan,
    exitPolicy: document.strategyDecision.exitPolicy,
    holdDueAt,
    accountingHash,
    accountId: document.bindings.accountId,
    symbol: intentTarget.symbol,
    exitSide: intentTarget.side === OrderSide.Buy ? OrderSide.Sell : OrderSide.Buy,
  }
}

describe('post-release close recovery (2026-12-30 MSFT regression)', () => {
  test('3 pending preflights followed by ProtectionRelease stale quote stays SUCCESS/CLOSE_QUOTE_PENDING, preserves lastProtectionRelease and deadline, and closes once via fast quote or canonical fallback', async () => {
    for (const recoveryPath of ['fresh-quote', 'canonical-fallback'] as const) {
      const setup = await prepareBoundPosition()
      const holdDueMs = Date.parse(setup.holdDueAt)
      // Simulate the 2026-12-30 timeline: exit window opens, 3 pending waits occur, then ProtectionRelease fires with stale quote.
      const tCancelMs = holdDueMs - 28_000
      const releaseAt = new Date(tCancelMs + 3_000).toISOString()
      const releaseMs = Date.parse(releaseAt)
      const commitDeadlineAt = new Date(releaseMs + 10_000).toISOString()

      let brokerMode: 'pending' | 'exact' = 'pending'
      let quoteMode: 'fresh' | 'stale' = 'stale'
      let controllerState = makeControllerState()
      let currentPositions: readonly Position[] = [{ ...setup.openPosition, observedAt: releaseAt }]
      let currentOrders: readonly Order[] = [
        { ...setup.filledEntryOrder, observedAt: releaseAt },
        {
          schemaVersion: 'bayn.order.v3',
          accountId: setup.accountId,
          brokerOrderId: 'prot-leg-1',
          clientOrderId: 'prot-client-1',
          intentId: protectionIntentId,
          symbol: setup.symbol,
          side: setup.exitSide,
          orderType: OrderType.Limit,
          timeInForce: TimeInForce.Day,
          quantityAtoms: setup.filledEntryOrder.filledQuantityAtoms,
          filledQuantityAtoms: '0',
          limitPriceMicros: setup.exitPlan.levels.profitLimitPriceMicros,
          status: OrderStatus.New,
          observedAt: releaseAt,
        },
        {
          schemaVersion: 'bayn.order.v3',
          accountId: setup.accountId,
          brokerOrderId: 'prot-leg-2',
          clientOrderId: 'prot-client-2',
          intentId: protectionIntentId,
          symbol: setup.symbol,
          side: setup.exitSide,
          orderType: OrderType.StopLimit,
          timeInForce: TimeInForce.Day,
          quantityAtoms: setup.filledEntryOrder.filledQuantityAtoms,
          filledQuantityAtoms: '0',
          stopPriceMicros: setup.exitPlan.levels.stopPriceMicros,
          limitPriceMicros: setup.exitPlan.levels.stopLimitPriceMicros,
          status: OrderStatus.New,
          observedAt: releaseAt,
        },
      ]
      const submitted: { readonly intentId: string; readonly quantityAtoms?: string; readonly protectionClose: boolean }[] = []
      const boundClosures: ExecutionCycleClosure[] = []
      let stagedClosure: ExecutionCycleClosure | undefined
      let storedClosure: ExecutionCycleClosure | undefined
      let latestReplan: ExecutionCycleClosure | undefined
      const storedIntents = new Map<string, StoredIntent>([[setup.terminalEntryRecord.intent.intentId, setup.terminalEntryRecord]])
      const mutationEvents = new Map<string, MutationEvent>()

      const makeReleaseEvidence = (at: string) => {
        const account: AccountSnapshot = {
          ...baseNative.portfolio.brokerState.account,
          accountId: setup.accountId,
          observedAt: at,
        }
        const cut = makeExactBrokerCut({
          account,
          positions: currentPositions.map((p) => ({ ...p, observedAt: at })),
          orders: currentOrders.map((o) => ({ ...o, observedAt: at })),
          accountingHash: setup.accountingHash,
          observedAt: at,
        })
        const portfolio = Result.getOrThrow(
          decodeJevPortfolio({
            purpose: JevPurpose.Manage,
            entryDecisionHash: setup.document.contentHash,
            exitPolicy: setup.exitPolicy,
            brokerState: cut.brokerState,
            protectionIntentIds: [protectionIntentId],
            entryIntentIds: [setup.terminalEntryRecord.intent.intentId],
            entryFills: [setup.entryFill],
            entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
            protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
            exitRequestedAt: at,
            profitExitRequested: false,
          }),
        )
        const trigger = Result.getOrThrow(
          decideJevExit({
            cycleId: setup.boundCycle.identity.cycleId,
            sessionDate: setup.boundCycle.identity.executionSessionDate,
            protocol: fixtureProtocol,
            portfolio,
            observedAt: at,
            trigger: { reason: JevExitReason.ProtectionReleased },
          }),
        )
        return {
          _tag: 'ProtectionRelease' as const,
          trigger: { ...trigger, entryDecisionHash: setup.document.contentHash, commitDeadlineAt },
          reconciliation: {
            brokerState: cut.brokerState,
            riskContext: {
              tradingDate: setup.boundCycle.identity.executionSessionDate,
              authority: {
                schemaVersion: 'bayn.paper-authority.v1' as const,
                generationHash,
                maximum: Authority.Execution,
                effective: Authority.Execution,
                kill: KillState.Clear,
                version: 1,
                updatedAt: at,
              },
              authorityObservedAt: at,
              unknownMutationCount: 0,
              dailyTradedNotionalMicros: '0',
              dayStartEquityMicros: account.equityMicros,
              peakEquityMicros: account.equityMicros,
            },
          },
          protectionClose: {
            proofId: releaseProofId,
            accountId: setup.accountId,
            cycleId: setup.boundCycle.identity.cycleId,
            reconciliationId: cut.reconciliation.reconciliationId,
            authorityGenerationHash: generationHash,
            protectionIntentId,
            symbol: setup.symbol,
            signedQuantityAtoms: setup.openPosition.quantityAtoms,
            checkedAt: at,
            releasedOrderIds: ['prot-leg-1', 'prot-leg-2'],
          },
        }
      }

      const releaseRef: ProtectionReleaseReference = {
        proofId: releaseProofId,
        cycleId: setup.boundCycle.identity.cycleId,
        checkedAt: releaseAt,
      }
      const releaseEvidence = makeReleaseEvidence(releaseAt)

      const closureStore: ExecutionCycleClosureStoreShape = {
        read: () => Effect.sync(() => Option.fromUndefinedOr(storedClosure)),
        readStagedProtectionClose: (proofId, cycleId) =>
          Effect.sync(() =>
            stagedClosure !== undefined &&
            stagedClosure.cycleId === cycleId &&
            stagedClosure.document.plannerInput?.protectionClose?.proofId === proofId
              ? Option.some(stagedClosure)
              : Option.none(),
          ),
        readLatestReplan: () => Effect.sync(() => Option.fromUndefinedOr(latestReplan)),
        stageProtectionClose: (closure) =>
          Effect.sync(() => {
            if (stagedClosure !== undefined) return false
            stagedClosure = closure
            return true
          }),
        bind: (closure) =>
          Effect.sync(() => {
            storedClosure = closure
            boundClosures.push(closure)
            return closure
          }),
        bindReplan: (closure) =>
          Effect.sync(() => {
            latestReplan = closure
            return closure
          }),
        containsIntent: (intentId) =>
          Effect.sync(() =>
            [...(storedClosure?.document.orderedIntentIds ?? []), ...(latestReplan?.document.orderedIntentIds ?? [])].includes(
              intentId,
            ),
          ),
      }

      const acceptSubmit = (intentId: string, protectionClose: boolean) =>
        Effect.gen(function* () {
          const occurredAt = new Date(yield* Clock.currentTimeMillis).toISOString()
          const record = storedIntents.get(intentId)
          submitted.push({
            intentId,
            ...(record?.intent.quantityAtoms === undefined ? {} : { quantityAtoms: record.intent.quantityAtoms }),
            protectionClose,
          })
          if (record !== undefined) {
            storedIntents.set(intentId, {
              ...record,
              intent: { ...record.intent, state: IntentState.Acknowledged },
            })
          }
          const event: MutationEvent = {
            schemaVersion: 'bayn.paper-mutation-event.v1',
            eventId: String(submitted.length).padStart(64, '1'),
            mutationId: String(submitted.length).padStart(64, '2'),
            intentId,
            sequence: 2,
            operation: MutationOperation.Submit,
            eventType: MutationEventType.SubmitAccepted,
            requestHash: String(submitted.length).padStart(64, '3'),
            consistencyDelayMs: 1_000,
            brokerOrderId: `close-order-${submitted.length}`,
            occurredAt,
          }
          mutationEvents.set(`${intentId}:${MutationOperation.Submit}`, event)
          return event
        })

      const executionProgram = {
        ...sandboxExecutionProgram,
        recordReconciliation: () => Effect.void,
        invalidateBrokerState: Effect.void,
        recover: () => Effect.die('unexpected recover'),
        cancel: () => Effect.die('unexpected cancel'),
        submit: (intentId: string) => acceptSubmit(intentId, false),
        submitProtectionClose: (
          protectionClose: { readonly intent: Intent; readonly bind: Effect.Effect<void, unknown> },
        ) =>
          protectionClose.bind.pipe(Effect.andThen(acceptSubmit(protectionClose.intent.intentId, true))),
      } as unknown as ExecutionProgram

      const input = {
        accountId: setup.accountId,
        authorityGenerationHash: generationHash,
        reconciliationIntervalMs: 30_000,
        reconciliationPassTimeoutMs: 30_000,
        strategy: fixtureRuntime,
        intradayMarketData: makeMarketData(() => quoteMode, setup.symbol),
        executionProgram,
        brokerEnvironment: BrokerEnvironment.Sandbox,
        executionCycleClosureStore: closureStore,
        readProtectionClose: () => Effect.succeed(releaseEvidence),
      }
      const preparation = Result.getOrThrow(prepareObserveStartup(input))
      const services = makeExactReconciliationServices(Authority.Execution)
      const cycleStore: CycleStoreShape = cycleStoreFixture({
        readOldestUnfinished: () => Effect.succeed(Option.some(setup.boundCycle)),
        readUnfinished: () => Effect.succeed([setup.boundCycle]),
        readDecisionDocument: () => Effect.succeed(Option.some(setup.document)),
      })
      const brokerRead: BrokerReadShape = {
        ...services.brokerRead,
        account: Effect.suspend(() =>
          brokerMode === 'pending'
            ? Effect.fail(
                new BrokerReadError({
                  operation: 'preflight',
                  kind: BrokerReadErrorKind.ObservationPending,
                  retryable: true,
                  message: 'Broker observation is awaiting a fresh post-mutation cut',
                }),
              )
            : Clock.currentTimeMillis.pipe(
                Effect.map((now) => {
                  const at = new Date(now).toISOString()
                  return {
                    value: {
                      ...baseNative.portfolio.brokerState.account,
                      id: setup.accountId,
                      status: 'ACTIVE' as const,
                      currency: 'USD',
                      cashReportingQuantumMicros: '1',
                      lastEquityMicros: baseNative.portfolio.brokerState.account.equityMicros,
                      cryptoStatus: null,
                      cryptoFeeTier: null,
                      nonMarginableBuyingPowerMicros: null,
                      accountBlocked: false,
                      tradingBlocked: false,
                      tradeSuspendedByUser: false,
                      shortingEnabled: true,
                      observedAt: at,
                    },
                    evidence: makeEvidence('account', at),
                  }
                }),
              ),
        ),
        positions: Clock.currentTimeMillis.pipe(
          Effect.map((now) => {
            const at = new Date(now).toISOString()
            return {
              value: currentPositions.map((p) => ({
                accountId: p.accountId,
                assetId: `asset-${p.symbol}`,
                symbol: p.symbol,
                exchange: 'NASDAQ' as const,
                assetClass: 'us_equity' as const,
                side: BigInt(p.quantityAtoms) < 0n ? ('short' as const) : ('long' as const),
                quantityAtoms: p.quantityAtoms,
                averageEntryPriceMicros: p.averageEntryPriceMicros,
                costBasisMicros: p.costBasisMicros,
                marketPriceMicros: p.marketPriceMicros,
                marketValueMicros: p.marketValueMicros,
                unrealizedPnlMicros: p.unrealizedPnlMicros,
                observedAt: at,
              })),
              evidence: makeEvidence('positions', at),
            }
          }),
        ),
        orders: () =>
          Clock.currentTimeMillis.pipe(
            Effect.map((now) => {
              const at = new Date(now).toISOString()
              return {
                value: currentOrders.map((o) => ({
                  accountId: o.accountId,
                  brokerOrderId: o.brokerOrderId ?? 'order-1',
                  clientOrderId: o.clientOrderId,
                  assetId: `asset-${o.symbol}`,
                  symbol: o.symbol,
                  assetClass: 'us_equity' as const,
                  orderClass: 'simple' as const,
                  side: o.side === OrderSide.Buy ? ('buy' as const) : ('sell' as const),
                  orderType: o.orderType === OrderType.Limit ? ('limit' as const) : o.orderType === OrderType.StopLimit ? ('stop_limit' as const) : ('market' as const),
                  timeInForce: o.timeInForce === TimeInForce.Day ? ('day' as const) : ('gtc' as const),
                  status: o.status === OrderStatus.Filled ? ('filled' as const) : o.status === OrderStatus.Canceled ? ('canceled' as const) : ('new' as const),
                  ...(o.quantityAtoms === undefined ? {} : { quantityAtoms: o.quantityAtoms }),
                  filledQuantityAtoms: o.filledQuantityAtoms,
                  ...(o.limitPriceMicros === undefined ? {} : { limitPriceMicros: o.limitPriceMicros }),
                  ...(o.stopPriceMicros === undefined ? {} : { stopPriceMicros: o.stopPriceMicros }),
                  extendedHours: false,
                  createdAt: o.observedAt,
                  submittedAt: o.observedAt,
                  updatedAt: at,
                  ...(o.status === OrderStatus.Filled ? { filledAt: o.observedAt } : {}),
                  observedAt: at,
                })),
                evidence: makeEvidence('orders', at),
              }
            }),
          ),
        fillActivities: () =>
          Clock.currentTimeMillis.pipe(
            Effect.map((now) => {
              const at = new Date(now).toISOString()
              return {
                value: {
                  items: [
                    {
                      accountId: setup.accountId,
                      activityId: setup.entryFill.fillId,
                      cumulativeQuantityAtoms: setup.entryFill.quantityAtoms,
                      leavesQuantityAtoms: '0',
                      priceAtoms: setup.entryFill.priceAtoms,
                      quantityAtoms: setup.entryFill.quantityAtoms,
                      side: setup.entryFill.side === OrderSide.Buy ? ('buy' as const) : ('sell' as const),
                      symbol: setup.entryFill.symbol,
                      transactionTime: setup.entryFill.occurredAt,
                      brokerOrderId: setup.entryFill.brokerOrderId,
                      type: 'FILL' as const,
                      orderStatus: 'filled' as const,
                    },
                  ],
                },
                evidence: makeEvidence('fills', at),
              }
            }),
          ),
        feeActivities: () =>
          Clock.currentTimeMillis.pipe(
            Effect.map((now) => ({ value: { items: [] }, evidence: makeEvidence('fees', new Date(now).toISOString()) })),
          ),
      } as unknown as BrokerReadShape
      const executionStore = {
        ...services.executionStore,
        completeHistory: () => Effect.succeed(new Set([setup.entryFill.fillId])),
        accountMany: () => Effect.succeed([]),
        bindings: () =>
          Effect.sync(() =>
            currentOrders
              .filter((o): o is Order & { readonly intentId: string } => o.intentId !== undefined)
              .map((o) => ({ intentId: o.intentId, clientOrderId: o.clientOrderId })),
          ),
        restrictAuthority: (reason: string) => Effect.die(new Error(`unexpected restrictAuthority: ${reason}`)),
        reconcile: (_: unknown, snapshotEffect: Effect.Effect<{ readonly reconciledAt: string; readonly fills: readonly unknown[] }, unknown>) =>
          snapshotEffect.pipe(
            Effect.map((snapshot) => {
              const at = snapshot.reconciledAt
              const account: AccountSnapshot = {
                ...baseNative.portfolio.brokerState.account,
                accountId: setup.accountId,
                observedAt: at,
              }
              const cut = makeExactBrokerCut({
                account,
                positions: currentPositions.map((p) => ({ ...p, observedAt: at })),
                orders: currentOrders.map((o) => ({ ...o, observedAt: at })),
                accountingHash: setup.accountingHash,
                observedAt: at,
              })
              return {
                snapshot,
                persisted: {
                  equityFees: [],
                  reentryFills: [setup.entryFill],
                  reconciliation: cut.report.reconciliation,
                  metrics: cut.report.metrics,
                  accountingHash: cut.brokerState.accountingHash,
                  riskContext: {
                    tradingDate: setup.boundCycle.identity.executionSessionDate,
                    authority: {
                      schemaVersion: 'bayn.paper-authority.v1' as const,
                      generationHash,
                      maximum: Authority.Execution,
                      effective: Authority.Execution,
                      kill: KillState.Clear,
                      version: 1,
                      updatedAt: at,
                    },
                    authorityObservedAt: at,
                    unknownMutationCount: 0,
                    dailyTradedNotionalMicros: '0',
                    dayStartEquityMicros: account.equityMicros,
                    peakEquityMicros: account.equityMicros,
                  },
                },
              }
            }),
          ),
      }

      const driverEffect = Result.getOrThrow(
        makeRecoveryFirstCycleDriver(
          input,
          { cycleBindingId: setup.boundCycle.identity.qualificationRunId, recordPass: () => Effect.void },
          preparation,
          setup.policy,
          { _tag: 'Mutation', executionProgram },
          () => Effect.die('unexpected buildDecision'),
          'mutation autonomous cycle loop',
        ),
      )

      const run = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(releaseMs)
          const driver = yield* driverEffect

          // 3 BROKER_OBSERVATION_PENDING waits (mirrors 19:59:40-42Z) populating cadence.lastFailure.
          for (let i = 0; i < 3; i += 1) {
            const cmd = {
              controllerKey,
              epoch: 1,
              sequence: controllerState.nextSequence,
              issuedAt: yield* currentUtcInstant,
              sourceRevision,
            }
            const outcome = yield* advanceExecutionOnce(cmd, driver)
            expect(outcome._tag).toBe('Waiting')
            expect(outcome.observation).toMatchObject({
              result: 'SUCCESS',
              outcome: 'WAITING',
              waitReason: 'BROKER_OBSERVATION_PENDING',
            })
            expect(outcome.nextDelayMs).toBe(1_000)
            controllerState = Result.getOrThrow(
              completeExecutionControllerTick(
                controllerState,
                { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: controllerState.nextSequence },
                { completedAt: yield* currentUtcInstant, observation: outcome.observation, outcome: toTickOutcome(outcome) },
                sourceRevision,
              ),
            )
            // On the final pending wait, advance only 250ms so ProtectionRelease arrives early while the same
            // post-mutation snapshot has still not arrived and before the 1s pending deadline expires.
            yield* TestClock.adjust(i === 2 ? 250 : 1_000)
          }
          const pendingNextDueAt = controllerState.nextDueAt
          expect(pendingNextDueAt).toBeDefined()

          // Now ProtectionRelease arrives early while quote is stale and the post-mutation snapshot is still missing.
          const releaseCmd = {
            controllerKey,
            epoch: 1,
            sequence: controllerState.nextSequence,
            issuedAt: yield* currentUtcInstant,
            sourceRevision,
            protectionRelease: releaseRef,
          }
          const releasePass = yield* advanceExecutionOnce(releaseCmd, driver)
          expect(releasePass._tag).toBe('Waiting')
          expect(releasePass.observation).toMatchObject({
            result: 'SUCCESS',
            outcome: 'RECOVERED',
            recoveryAction: 'WAITING',
            waitReason: 'CLOSE_QUOTE_PENDING',
          })
          // Must NOT flip from SUCCESS pending to Blocked / FAILURE / reconcile with stale ObservationPending message.
          expect(releasePass.observation.result).toBe('SUCCESS')
          expect(releasePass.nextWakeAt).toBeDefined()
          expect(releasePass.nextWakeAt! < setup.holdDueAt).toBe(true)
          expect(releasePass.nextWakeAt! <= commitDeadlineAt).toBe(true)

          controllerState = {
            ...controllerState,
            lastProtectionRelease: { ...releaseRef, sequence: controllerState.nextSequence },
          }
          controllerState = Result.getOrThrow(
            completeExecutionControllerTick(
              controllerState,
              { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: controllerState.nextSequence },
              { completedAt: yield* currentUtcInstant, observation: releasePass.observation, outcome: toTickOutcome(releasePass) },
              sourceRevision,
            ),
          )
          // Earlier future pending deadline and immediate market wake eligibility are both preserved.
          expect(controllerState.nextDueAt).toBe(pendingNextDueAt)
          expect(controllerState.marketEligibleAt).toBeUndefined()
          expect(controllerState.nextDueAt! < setup.holdDueAt).toBe(true)
          expect(decideSharedMarketDataWake(controllerState, Date.parse(yield* currentUtcInstant))).toEqual({
            _tag: 'Forward',
          })

          // A second early wake while the quote is still stale and the post-mutation snapshot is still missing
          // must stay SUCCESS/CLOSE_QUOTE_PENDING and keep the exact same earlier deadline (no +5s timer reset).
          yield* TestClock.adjust(250)
          const repeatedStalePass = yield* advanceExecutionOnce(
            {
              controllerKey,
              epoch: 1,
              sequence: controllerState.nextSequence,
              issuedAt: yield* currentUtcInstant,
              sourceRevision,
              protectionRelease: releaseRef,
            },
            driver,
          )
          expect(repeatedStalePass._tag).toBe('Waiting')
          expect(repeatedStalePass.observation).toMatchObject({
            result: 'SUCCESS',
            outcome: 'RECOVERED',
            recoveryAction: 'WAITING',
            waitReason: 'CLOSE_QUOTE_PENDING',
          })
          controllerState = Result.getOrThrow(
            completeExecutionControllerTick(
              controllerState,
              { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: controllerState.nextSequence },
              {
                completedAt: yield* currentUtcInstant,
                observation: repeatedStalePass.observation,
                outcome: toTickOutcome(repeatedStalePass),
              },
              sourceRevision,
            ),
          )
          expect(controllerState.nextDueAt).toBe(pendingNextDueAt)
          expect(controllerState.marketEligibleAt).toBeUndefined()

          // Recovery path (a) fresh quote arrives before cutoff; (b) canonical BrokerObservation arrives while quote stays stale.
          if (recoveryPath === 'fresh-quote') {
            quoteMode = 'fresh'
            yield* TestClock.adjust(250)
            const fastClose = yield* advanceExecutionOnce(
              {
                controllerKey,
                epoch: 1,
                sequence: controllerState.nextSequence,
                issuedAt: yield* currentUtcInstant,
                sourceRevision,
                protectionRelease: releaseRef,
              },
              driver,
            )
            expect(fastClose._tag).toBe('Waiting')
            expect(fastClose.observation).toMatchObject({
              result: 'SUCCESS',
              outcome: 'RECOVERED',
              recoveryAction: 'WAITING',
              waitReason: 'POST_MUTATION_RECONCILIATION',
            })
            // Duplicate ProtectionRelease wake must NOT submit a second close.
            yield* advanceExecutionOnce(
              {
                controllerKey,
                epoch: 1,
                sequence: controllerState.nextSequence + 1,
                issuedAt: yield* currentUtcInstant,
                sourceRevision,
                protectionRelease: releaseRef,
              },
              driver,
            )
            return { submitted, boundClosures }
          } else {
            // Canonical BrokerObservation arrives; protectionRelease hint is cleared; broker read returns EXACT.
            brokerMode = 'exact'
            currentOrders = currentOrders.map((order) =>
              order.intentId === protectionIntentId ? { ...order, status: OrderStatus.Canceled } : order,
            )
            yield* TestClock.adjust(1_000)
            const fallbackClose = yield* advanceExecutionOnce(
              {
                controllerKey,
                epoch: 1,
                sequence: controllerState.nextSequence,
                issuedAt: yield* currentUtcInstant,
                sourceRevision,
              },
              driver,
            )
            expect(fallbackClose._tag).toBe('Waiting')
            expect(fallbackClose.observation).toMatchObject({
              result: 'SUCCESS',
              outcome: 'RECOVERED',
              recoveryAction: 'WAITING',
              waitReason: 'POST_MUTATION_RECONCILIATION',
            })
            return { submitted, boundClosures }
          }
        }).pipe(
          Effect.provideService(BrokerRead, brokerRead),
          Effect.provideService(CycleStore, cycleStore),
          withExecutionStores(executionStore as unknown as ExecutionStores),
          withFixtureIntentStore({
            ...noProtection,
            read: (id) => Effect.sync(() => Option.fromUndefinedOr(storedIntents.get(id))),
            protectionForCycle: () => Effect.succeed([]),
            commitClosing: (intent, decision) =>
              Effect.sync(() => {
                storedIntents.set(intent.intentId, {
                  intent,
                  decision,
                  stateVersion: 1,
                  updatedAt: intent.createdAt,
                })
                return { deduplicated: false, record: storedIntents.get(intent.intentId)! }
              }),
          }),
          withFixtureMutationStore({
            latest: (intentId, op) => Effect.sync(() => mutationEvents.get(`${intentId}:${op}`)),
          }),
          Effect.provideService(WriterFence, services.writerFence),
          Effect.provideService(JevPositionStore, {
            read: () =>
              Effect.sync(() =>
                Result.getOrThrow(
                  decodeJevPortfolio({
                    purpose: JevPurpose.Manage,
                    entryDecisionHash: setup.document.contentHash,
                    exitPolicy: setup.exitPolicy,
                    brokerState: makeExactBrokerCut({
                      account: {
                        ...baseNative.portfolio.brokerState.account,
                        accountId: setup.accountId,
                        observedAt: releaseAt,
                      },
                      positions: currentPositions,
                      orders: currentOrders,
                      accountingHash: setup.accountingHash,
                      observedAt: releaseAt,
                    }).brokerState,
                    protectionIntentIds: [protectionIntentId],
                    entryIntentIds: [setup.terminalEntryRecord.intent.intentId],
                    entryFills: [setup.entryFill],
                    entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
                    protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
                    exitRequestedAt: releaseAt,
                    profitExitRequested: false,
                  }),
                ) as JevManagedPortfolio,
              ),
          }),
          Effect.provideService(DecisionConstruction, {
            observe: constructObserveShadowDecision,
            execution: constructExecutionDecision,
          }),
          Effect.provide(entryInferenceFixtureLayer),
          withEmptyCandidateObservations,
          provideJevTestServices,
          Effect.provide(TestClock.layer()),
        ),
      )

      expect(run.submitted).toHaveLength(1)
      expect(run.submitted[0]?.protectionClose).toBe(recoveryPath === 'fresh-quote')
      expect(run.boundClosures).toHaveLength(1)
    }
  })
})

describe('stalled observation, mid-pass error routing, and terminal close recovery', () => {
  test('mid-pass ObservationPending in build-decision waits 1s as BROKER_OBSERVATION_PENDING while CASH_FEES_PENDING waits 30s and real errors fail', async () => {
    for (const scenario of [
      { kind: 'pending', retryable: true, expectedOutcome: 'WAITING', expectedDelay: 1_000 },
      { kind: 'cash-fees', retryable: true, expectedOutcome: 'WAITING', expectedDelay: 30_000 },
      { kind: 'transport', retryable: true, expectedOutcome: 'FAILURE', expectedDelay: 30_000 },
    ] as const) {
      const fixture = await executionLifecycleFixture()
      const services = makeExactReconciliationServices(Authority.Execution)
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(evaluatedAt))
          const driver = yield* fixtureRecoveryDriver(fixture, () =>
            Effect.fail(
              new CycleDecisionBuildError({
                failure: 'market-data',
                message: 'same-pass broker reconciliation read failed',
                cause: retryableOperationalError({
                  component: 'market-data',
                  operation: 'reconciliation',
                  message: 'same-pass broker reconciliation read failed',
                  cause: new BrokerReadError({
                    operation: 'preflight',
                    kind:
                      scenario.kind === 'transport'
                        ? BrokerReadErrorKind.Transport
                        : BrokerReadErrorKind.ObservationPending,
                    retryable: scenario.retryable,
                    ...(scenario.kind === 'cash-fees' ? { observationFailure: 'CASH_FEES_PENDING' as const } : {}),
                    message:
                      scenario.kind === 'transport'
                        ? 'upstream transport error'
                        : 'Broker observation is awaiting a fresh post-mutation cut',
                  }),
                }),
              }),
            ),
          )
          return yield* driver.advance
        }).pipe(
          Effect.provideService(BrokerRead, services.brokerRead),
          Effect.provideService(
            CycleStore,
            cycleStoreFixture({ readOldestUnfinished: () => Effect.succeed(Option.some(harnessCycle)) }),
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

      if (scenario.expectedOutcome === 'WAITING') {
        expect(result.observation).toMatchObject({
          result: 'SUCCESS',
          waitReason: 'BROKER_OBSERVATION_PENDING',
        })
        expect(result.nextDelayMs).toBe(scenario.expectedDelay)
      } else {
        expect(result.observation).toMatchObject({
          result: 'FAILURE',
          operation: 'build-decision',
        })
      }
    }
  })

  test('terminal close ObservationPending returns BROKER_OBSERVATION_PENDING while CASH_FEES_PENDING returns COMPLETION_EVIDENCE_PENDING', async () => {
    const setup = await prepareBoundPosition()
    const observedAt = new Date(Date.parse(setup.holdDueAt) - 10_000).toISOString()
    const closeWindow = {
      startAt: new Date(Date.parse(observedAt) - 1_000).toISOString(),
      submitCutoffAt: new Date(Date.parse(observedAt) + 60_000).toISOString(),
      expiresAt: new Date(Date.parse(observedAt) + 120_000).toISOString(),
    }
    const intentTarget = setup.document.targetPlan.intentTargets[0]!
    const deltaRisk = setup.document.deltaRisk[0]!
    const closeIntent: Intent = {
      ...setup.terminalEntryRecord.intent,
      intentId: '5'.repeat(64),
      clientOrderId: 'close-client-1',
      side: setup.exitSide,
      state: IntentState.Terminal,
      terminalOutcome: TerminalOutcome.Canceled,
    }
    const closeDocument: ExecutionDecisionDocument = {
      ...setup.document,
      orderedIntentIds: [closeIntent.intentId],
      targetPlan: {
        ...setup.document.targetPlan,
        intentTargets: [{ ...intentTarget, side: setup.exitSide }],
      } as ExecutionDecisionDocument['targetPlan'],
      deltaRisk: [{ ...deltaRisk }],
    }
    const closure = Result.getOrThrow(
      makeExecutionCycleClosure({
        schemaVersion: legacyCycleClosureSchemaVersion,
        cycleId: setup.boundCycle.identity.cycleId,
        entryDecisionHash: setup.document.contentHash,
        document: closeDocument,
        createdAt: observedAt,
        expiresAt: closeWindow.expiresAt,
      }),
    )
    const store: ExecutionCycleClosureStoreShape = {
      read: () => Effect.succeed(Option.some(closure)),
      readLatestReplan: () => Effect.succeed(Option.none()),
      bind: (value) => Effect.succeed(value),
      bindReplan: (value) => Effect.succeed(value),
      containsIntent: () => Effect.succeed(false),
    }

    for (const observationFailure of [undefined, 'CASH_FEES_PENDING'] as const) {
      const pendingRead = Effect.fail(
        new BrokerReadError({
          operation: 'preflight',
          kind: BrokerReadErrorKind.ObservationPending,
          retryable: true,
          ...(observationFailure === undefined ? {} : { observationFailure }),
          message: 'terminal close observation pending',
        }),
      )
      const outcome = await Effect.runPromise(
        ensureExecutionCycleClosure({
          input: {
            accountId: setup.accountId,
            authorityGenerationHash: generationHash,
            reconciliationIntervalMs: 30_000,
            reconciliationPassTimeoutMs: 30_000,
            strategy: fixtureRuntime,
            executionCycleClosureStore: store,
          },
          preparation: Result.getOrThrow(
            prepareObserveStartup({
              accountId: setup.accountId,
              authorityGenerationHash: generationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy: fixtureRuntime,
            }),
          ),
          policy: setup.policy,
          cycle: setup.boundCycle,
          entryDocument: setup.document,
          closeWindow,
          reconcile: pendingRead,
          refreshReconciliation: pendingRead,
          existing: closure,
        }).pipe(
          withFixtureIntentStore({
            ...noProtection,
            read: () =>
              Effect.succeed(
                Option.some({
                  intent: closeIntent,
                  decision: deltaRisk.evaluation.decision,
                  stateVersion: 4,
                  updatedAt: observedAt,
                }),
              ),
          }),
          withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
          Effect.provideService(DecisionConstruction, {
            observe: constructObserveShadowDecision,
            execution: constructExecutionDecision,
          }),
          Effect.provide(entryInferenceFixtureLayer),
          Effect.provide(TestClock.layer()),
        ),
      )
      expect(outcome).toMatchObject({
        _tag: 'Wait',
        waitReason:
          observationFailure === 'CASH_FEES_PENDING' ? 'COMPLETION_EVIDENCE_PENDING' : 'BROKER_OBSERVATION_PENDING',
      })
    }
  })

  test('late protective stop fill observed flat after CLOSE_QUOTE_PENDING completes with zero close submissions', async () => {
    const setup = await prepareBoundPosition()
    const at = new Date(Date.parse(setup.holdDueAt) + 1_000).toISOString()
    const account: AccountSnapshot = {
      ...baseNative.portfolio.brokerState.account,
      accountId: setup.accountId,
      observedAt: at,
    }
    const flatCut = makeExactBrokerCut({
      account,
      positions: [],
      orders: [{ ...setup.filledEntryOrder, observedAt: at }],
      accountingHash: setup.accountingHash,
      observedAt: at,
    })
    const flatFacts: ReconciliationPassResult = {
      ...flatCut,
      riskContext: {
        tradingDate: setup.boundCycle.identity.executionSessionDate,
        authority: {
          schemaVersion: 'bayn.paper-authority.v1',
          generationHash,
          maximum: Authority.Execution,
          effective: Authority.Execution,
          kill: KillState.Clear,
          version: 1,
          updatedAt: at,
        },
        authorityObservedAt: at,
        unknownMutationCount: 0,
        dailyTradedNotionalMicros: '0',
        dayStartEquityMicros: account.equityMicros,
        peakEquityMicros: account.equityMicros,
      },
    }
    let closeBinds = 0
    const store: ExecutionCycleClosureStoreShape = {
      read: () => Effect.succeed(Option.none()),
      readLatestReplan: () => Effect.succeed(Option.none()),
      bind: (value) =>
        Effect.sync(() => {
          closeBinds += 1
          return value
        }),
      bindReplan: (value) => Effect.succeed(value),
      containsIntent: () => Effect.succeed(false),
    }
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(at))
        return yield* ensureExecutionCycleClosure({
          input: {
            accountId: setup.accountId,
            authorityGenerationHash: generationHash,
            reconciliationIntervalMs: 30_000,
            reconciliationPassTimeoutMs: 30_000,
            strategy: fixtureRuntime,
            executionCycleClosureStore: store,
          },
          preparation: Result.getOrThrow(
            prepareObserveStartup({
              accountId: setup.accountId,
              authorityGenerationHash: generationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy: fixtureRuntime,
            }),
          ),
          policy: setup.policy,
          cycle: setup.boundCycle,
          entryDocument: setup.document,
          closeWindow: {
            startAt: new Date(Date.parse(at) - 5_000).toISOString(),
            submitCutoffAt: new Date(Date.parse(at) + 60_000).toISOString(),
            expiresAt: new Date(Date.parse(at) + 120_000).toISOString(),
          },
          reconcile: Effect.succeed(flatFacts),
          refreshReconciliation: Effect.succeed(flatFacts),
          existing: undefined,
        })
      }).pipe(
        withFixtureIntentStore({
          ...noProtection,
          read: (id) =>
            Effect.succeed(
              id === setup.terminalEntryRecord.intent.intentId ? Option.some(setup.terminalEntryRecord) : Option.none(),
            ),
        }),
        withFixtureMutationStore({
          latest: () =>
            Effect.succeed({
              intentId: setup.terminalEntryRecord.intent.intentId,
              operation: MutationOperation.Submit,
              eventType: MutationEventType.SubmitAccepted,
              brokerOrderId: setup.filledEntryOrder.brokerOrderId!,
              occurredAt: setup.document.createdAt,
            } as MutationEvent),
        }),
        Effect.provideService(DecisionConstruction, {
          observe: constructObserveShadowDecision,
          execution: constructExecutionDecision,
        }),
        Effect.provide(entryInferenceFixtureLayer),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(result._tag).toBe('Complete')
    expect(closeBinds).toBe(0)
  })
})

describe('restart recovery, partial fills, and mid-pass NO_ADMISSIBLE_CUT', () => {
  const makeBoundHarness = async (options?: {
    readonly initialPositionQty?: string
    readonly initialQuoteMode?: 'fresh' | 'stale'
    readonly initialBrokerMode?: 'pending' | 'exact' | 'no-admissible-cut' | 'transport'
    readonly initialProtectionRelease?: boolean
    readonly stagedOrStoredClosure?: ExecutionCycleClosure
    readonly extraIntent?: StoredIntent
  }) => {
    const setup = await prepareBoundPosition()
    const holdDueMs = Date.parse(setup.holdDueAt)
    const releaseAt = new Date(holdDueMs - 25_000).toISOString()
    const releaseMs = Date.parse(releaseAt)
    const commitDeadlineAt = new Date(releaseMs + 10_000).toISOString()
    const qtyAtoms = options?.initialPositionQty ?? setup.openPosition.quantityAtoms
    const isResidual = qtyAtoms !== setup.openPosition.quantityAtoms
    const fillPriceMicros = BigInt(setup.openPosition.averageEntryPriceMicros)
    const notionalMicros = String((BigInt(qtyAtoms) * fillPriceMicros) / 1_000_000_000n)

    let brokerMode: 'pending' | 'exact' | 'no-admissible-cut' | 'transport' = options?.initialBrokerMode ?? 'pending'
    let quoteMode: 'fresh' | 'stale' = options?.initialQuoteMode ?? 'stale'
    let releaseAvailable = options?.initialProtectionRelease ?? true
    let controllerState = makeControllerState()
    let currentPositions: readonly Position[] = [
      {
        ...setup.openPosition,
        quantityAtoms: qtyAtoms,
        costBasisMicros: notionalMicros,
        marketValueMicros: notionalMicros,
        observedAt: releaseAt,
      },
    ]
    let currentOrders: readonly Order[] = [
      { ...setup.filledEntryOrder, observedAt: releaseAt },
      {
        schemaVersion: 'bayn.order.v3',
        accountId: setup.accountId,
        brokerOrderId: 'prot-leg-1',
        clientOrderId: 'prot-client-1',
        intentId: protectionIntentId,
        symbol: setup.symbol,
        side: setup.exitSide,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: setup.filledEntryOrder.filledQuantityAtoms,
        filledQuantityAtoms: '0',
        limitPriceMicros: setup.exitPlan.levels.profitLimitPriceMicros,
        status: isResidual ? OrderStatus.Canceled : OrderStatus.New,
        observedAt: releaseAt,
      },
      {
        schemaVersion: 'bayn.order.v3',
        accountId: setup.accountId,
        brokerOrderId: 'prot-leg-2',
        clientOrderId: 'prot-client-2',
        intentId: protectionIntentId,
        symbol: setup.symbol,
        side: setup.exitSide,
        orderType: OrderType.StopLimit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: setup.filledEntryOrder.filledQuantityAtoms,
        filledQuantityAtoms: isResidual ? String(BigInt(setup.openPosition.quantityAtoms) - BigInt(qtyAtoms)) : '0',
        stopPriceMicros: setup.exitPlan.levels.stopPriceMicros,
        limitPriceMicros: setup.exitPlan.levels.stopLimitPriceMicros,
        status: isResidual ? OrderStatus.Canceled : OrderStatus.New,
        observedAt: releaseAt,
      },
    ]

    const submitted: { readonly intentId: string; readonly quantityAtoms?: string; readonly protectionClose: boolean }[] = []
    const boundClosures: ExecutionCycleClosure[] = []
    const replans: ExecutionCycleClosure[] = []
    let stagedClosure: ExecutionCycleClosure | undefined
    let storedClosure: ExecutionCycleClosure | undefined = options?.stagedOrStoredClosure
    let latestReplan: ExecutionCycleClosure | undefined
    const storedIntents = new Map<string, StoredIntent>([
      [setup.terminalEntryRecord.intent.intentId, setup.terminalEntryRecord],
      ...(options?.extraIntent === undefined ? [] : [[options.extraIntent.intent.intentId, options.extraIntent] as const]),
    ])
    const mutationEvents = new Map<string, MutationEvent>()

    const makeReleaseEvidence = (at: string) => {
      const account: AccountSnapshot = {
        ...baseNative.portfolio.brokerState.account,
        accountId: setup.accountId,
        observedAt: at,
      }
      const cut = makeExactBrokerCut({
        account,
        positions: currentPositions.map((p) => ({ ...p, observedAt: at })),
        orders: currentOrders.map((o) => ({ ...o, observedAt: at })),
        accountingHash: setup.accountingHash,
        observedAt: at,
      })
      const portfolio = Result.getOrThrow(
        decodeJevPortfolio({
          purpose: JevPurpose.Manage,
          entryDecisionHash: setup.document.contentHash,
          exitPolicy: setup.exitPolicy,
          brokerState: cut.brokerState,
          protectionIntentIds: [protectionIntentId],
          entryIntentIds: [setup.terminalEntryRecord.intent.intentId],
          entryFills: [setup.entryFill],
          entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
          protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
          exitRequestedAt: at,
          profitExitRequested: false,
        }),
      )
      const trigger = Result.getOrThrow(
        decideJevExit({
          cycleId: setup.boundCycle.identity.cycleId,
          sessionDate: setup.boundCycle.identity.executionSessionDate,
          protocol: fixtureProtocol,
          portfolio,
          observedAt: at,
          trigger: { reason: JevExitReason.ProtectionReleased },
        }),
      )
      return {
        _tag: 'ProtectionRelease' as const,
        trigger: { ...trigger, entryDecisionHash: setup.document.contentHash, commitDeadlineAt },
        reconciliation: {
          brokerState: cut.brokerState,
          riskContext: {
            tradingDate: setup.boundCycle.identity.executionSessionDate,
            authority: {
              schemaVersion: 'bayn.paper-authority.v1' as const,
              generationHash,
              maximum: Authority.Execution,
              effective: Authority.Execution,
              kill: KillState.Clear,
              version: 1,
              updatedAt: at,
            },
            authorityObservedAt: at,
            unknownMutationCount: 0,
            dailyTradedNotionalMicros: '0',
            dayStartEquityMicros: account.equityMicros,
            peakEquityMicros: account.equityMicros,
          },
        },
        protectionClose: {
          proofId: releaseProofId,
          accountId: setup.accountId,
          cycleId: setup.boundCycle.identity.cycleId,
          reconciliationId: cut.reconciliation.reconciliationId,
          authorityGenerationHash: generationHash,
          protectionIntentId,
          symbol: setup.symbol,
          signedQuantityAtoms: currentPositions[0]?.quantityAtoms ?? '0',
          checkedAt: at,
          releasedOrderIds: ['prot-leg-1', 'prot-leg-2'],
        },
      }
    }

    const releaseRef: ProtectionReleaseReference = {
      proofId: releaseProofId,
      cycleId: setup.boundCycle.identity.cycleId,
      checkedAt: releaseAt,
    }
    const releaseEvidence = releaseAvailable ? makeReleaseEvidence(releaseAt) : undefined
    const disposedQtyAtoms = BigInt(setup.openPosition.quantityAtoms) - BigInt(qtyAtoms)
    const disposedCostBasisMicros = ((disposedQtyAtoms * fillPriceMicros) / 1_000_000_000n).toString()
    const partialStopFill =
      disposedQtyAtoms > 0n
        ? {
            schemaVersion: 'bayn.fill.v2' as const,
            accountId: setup.accountId,
            fillId: 'partial-stop-fill-1',
            brokerOrderId: 'prot-leg-2',
            clientOrderId: 'prot-client-2',
            intentId: protectionIntentId,
            symbol: setup.symbol,
            side: setup.exitSide,
            quantityAtoms: disposedQtyAtoms.toString(),
            priceAtoms: String(fillPriceMicros * 1000n),
            feeMicros: '0',
            occurredAt: releaseAt,
          }
        : undefined
    const allFills = partialStopFill === undefined ? [setup.entryFill] : [setup.entryFill, partialStopFill]

    const closureStore: ExecutionCycleClosureStoreShape = {
      read: () => Effect.sync(() => Option.fromUndefinedOr(storedClosure)),
      readStagedProtectionClose: (proofId, cycleId) =>
        Effect.sync(() =>
          stagedClosure !== undefined &&
          stagedClosure.cycleId === cycleId &&
          stagedClosure.document.plannerInput?.protectionClose?.proofId === proofId
            ? Option.some(stagedClosure)
            : Option.none(),
        ),
      readLatestReplan: () => Effect.sync(() => Option.fromUndefinedOr(latestReplan)),
      stageProtectionClose: (closure) =>
        Effect.sync(() => {
          if (stagedClosure !== undefined) return false
          stagedClosure = closure
          return true
        }),
      bind: (closure) =>
        Effect.sync(() => {
          storedClosure = closure
          boundClosures.push(closure)
          return closure
        }),
      bindReplan: (closure) =>
        Effect.sync(() => {
          latestReplan = closure
          replans.push(closure)
          return closure
        }),
      containsIntent: (intentId) =>
        Effect.sync(() =>
          [...(storedClosure?.document.orderedIntentIds ?? []), ...(latestReplan?.document.orderedIntentIds ?? [])].includes(
            intentId,
          ),
        ),
    }

    const acceptSubmit = (intentId: string, protectionClose: boolean) =>
      Effect.gen(function* () {
        const occurredAt = new Date(yield* Clock.currentTimeMillis).toISOString()
        const record = storedIntents.get(intentId)
        submitted.push({
          intentId,
          ...(record?.intent.quantityAtoms === undefined ? {} : { quantityAtoms: record.intent.quantityAtoms }),
          protectionClose,
        })
        if (record !== undefined) {
          storedIntents.set(intentId, {
            ...record,
            intent: { ...record.intent, state: IntentState.Acknowledged },
          })
        }
        const event: MutationEvent = {
          schemaVersion: 'bayn.paper-mutation-event.v1',
          eventId: String(submitted.length).padStart(64, '4'),
          mutationId: String(submitted.length).padStart(64, '5'),
          intentId,
          sequence: 2,
          operation: MutationOperation.Submit,
          eventType: MutationEventType.SubmitAccepted,
          requestHash: String(submitted.length).padStart(64, '6'),
          consistencyDelayMs: 1_000,
          brokerOrderId: `close-order-${submitted.length}`,
          occurredAt,
        }
        mutationEvents.set(`${intentId}:${MutationOperation.Submit}`, event)
        return event
      })

    const executionProgram = {
      ...sandboxExecutionProgram,
      recordReconciliation: () => Effect.void,
      invalidateBrokerState: Effect.void,
      recover: () => Effect.die('unexpected recover'),
      cancel: () => Effect.die('unexpected cancel'),
      submit: (intentId: string) => acceptSubmit(intentId, false),
      submitProtectionClose: (protectionClose: { readonly intent: Intent; readonly bind: Effect.Effect<void, unknown> }) =>
        protectionClose.bind.pipe(Effect.andThen(acceptSubmit(protectionClose.intent.intentId, true))),
    } as unknown as ExecutionProgram

    const input = {
      accountId: setup.accountId,
      authorityGenerationHash: generationHash,
      reconciliationIntervalMs: 30_000,
      reconciliationPassTimeoutMs: 30_000,
      strategy: fixtureRuntime,
      intradayMarketData: makeMarketData(() => quoteMode, setup.symbol),
      executionProgram,
      brokerEnvironment: BrokerEnvironment.Sandbox,
      executionCycleClosureStore: closureStore,
      readProtectionClose: () => Effect.sync(() => (releaseAvailable ? releaseEvidence : undefined)),
    }
    const preparation = Result.getOrThrow(prepareObserveStartup(input))
    const services = makeExactReconciliationServices(Authority.Execution)
    const cycleStore: CycleStoreShape = cycleStoreFixture({
      readOldestUnfinished: () => Effect.succeed(Option.some(setup.boundCycle)),
      readUnfinished: () => Effect.succeed([setup.boundCycle]),
      readDecisionDocument: () => Effect.succeed(Option.some(setup.document)),
    })
    const brokerRead: BrokerReadShape = {
      ...services.brokerRead,
      account: Effect.suspend(() =>
        brokerMode === 'pending'
          ? Effect.fail(
              new BrokerReadError({
                operation: 'preflight',
                kind: BrokerReadErrorKind.ObservationPending,
                retryable: true,
                message: 'Broker observation is awaiting a fresh post-mutation cut',
              }),
            )
          : brokerMode === 'transport'
            ? Effect.fail(
                new BrokerReadError({
                  operation: 'preflight',
                  kind: BrokerReadErrorKind.Transport,
                  retryable: true,
                  message: 'transient pre-release transport error',
                }),
              )
            : brokerMode === 'no-admissible-cut'
            ? Effect.fail(
                new BrokerReadError({
                  operation: 'preflight',
                  kind: BrokerReadErrorKind.Timeout,
                  retryable: true,
                  observationFailure: 'NO_ADMISSIBLE_CUT',
                  message: 'no admissible broker observation cut',
                }),
              )
            : Clock.currentTimeMillis.pipe(
                Effect.map((now) => {
                  const at = new Date(now).toISOString()
                  return {
                    value: {
                      ...baseNative.portfolio.brokerState.account,
                      id: setup.accountId,
                      status: 'ACTIVE' as const,
                      currency: 'USD',
                      cashReportingQuantumMicros: '1',
                      lastEquityMicros: baseNative.portfolio.brokerState.account.equityMicros,
                      cryptoStatus: null,
                      cryptoFeeTier: null,
                      nonMarginableBuyingPowerMicros: null,
                      accountBlocked: false,
                      tradingBlocked: false,
                      tradeSuspendedByUser: false,
                      shortingEnabled: true,
                      observedAt: at,
                    },
                    evidence: makeEvidence('account', at),
                  }
                }),
              ),
      ),
      positions: Clock.currentTimeMillis.pipe(
        Effect.map((now) => {
          const at = new Date(now).toISOString()
          return {
            value: currentPositions.map((p) => ({
              accountId: p.accountId,
              assetId: `asset-${p.symbol}`,
              symbol: p.symbol,
              exchange: 'NASDAQ' as const,
              assetClass: 'us_equity' as const,
              side: BigInt(p.quantityAtoms) < 0n ? ('short' as const) : ('long' as const),
              quantityAtoms: p.quantityAtoms,
              averageEntryPriceMicros: p.averageEntryPriceMicros,
              costBasisMicros: p.costBasisMicros,
              marketPriceMicros: p.marketPriceMicros,
              marketValueMicros: p.marketValueMicros,
              unrealizedPnlMicros: p.unrealizedPnlMicros,
              observedAt: at,
            })),
            evidence: makeEvidence('positions', at),
          }
        }),
      ),
      orders: () =>
        Clock.currentTimeMillis.pipe(
          Effect.map((now) => {
            const at = new Date(now).toISOString()
            return {
              value: currentOrders.map((o) => ({
                accountId: o.accountId,
                brokerOrderId: o.brokerOrderId ?? 'order-1',
                clientOrderId: o.clientOrderId,
                assetId: `asset-${o.symbol}`,
                symbol: o.symbol,
                assetClass: 'us_equity' as const,
                orderClass: 'simple' as const,
                side: o.side === OrderSide.Buy ? ('buy' as const) : ('sell' as const),
                orderType: o.orderType === OrderType.Limit ? ('limit' as const) : o.orderType === OrderType.StopLimit ? ('stop_limit' as const) : ('market' as const),
                timeInForce: o.timeInForce === TimeInForce.Day ? ('day' as const) : ('gtc' as const),
                status: o.status === OrderStatus.Filled ? ('filled' as const) : o.status === OrderStatus.Canceled ? ('canceled' as const) : ('new' as const),
                ...(o.quantityAtoms === undefined ? {} : { quantityAtoms: o.quantityAtoms }),
                filledQuantityAtoms: o.filledQuantityAtoms,
                ...(o.limitPriceMicros === undefined ? {} : { limitPriceMicros: o.limitPriceMicros }),
                ...(o.stopPriceMicros === undefined ? {} : { stopPriceMicros: o.stopPriceMicros }),
                extendedHours: false,
                createdAt: o.observedAt,
                submittedAt: o.observedAt,
                updatedAt: at,
                ...(o.status === OrderStatus.Filled ? { filledAt: o.observedAt } : {}),
                observedAt: at,
              })),
              evidence: makeEvidence('orders', at),
            }
          }),
        ),
      fillActivities: () =>
        Clock.currentTimeMillis.pipe(
          Effect.map((now) => {
            const at = new Date(now).toISOString()
            return {
              value: {
                items: allFills.map((fill) => ({
                  accountId: setup.accountId,
                  activityId: fill.fillId,
                  cumulativeQuantityAtoms: fill.quantityAtoms,
                  leavesQuantityAtoms:
                    fill.brokerOrderId === 'prot-leg-2' ? qtyAtoms : '0',
                  priceAtoms: fill.priceAtoms,
                  quantityAtoms: fill.quantityAtoms,
                  side: fill.side === OrderSide.Buy ? ('buy' as const) : ('sell' as const),
                  symbol: fill.symbol,
                  transactionTime: fill.occurredAt,
                  brokerOrderId: fill.brokerOrderId,
                  type: fill.brokerOrderId === 'prot-leg-2' ? ('PARTIAL_FILL' as const) : ('FILL' as const),
                  orderStatus:
                    fill.brokerOrderId === 'prot-leg-2'
                      ? ('partially_filled' as const)
                      : ('filled' as const),
                })),
              },
              evidence: makeEvidence('fills', at),
            }
          }),
        ),
      feeActivities: () =>
        Clock.currentTimeMillis.pipe(
          Effect.map((now) => ({ value: { items: [] }, evidence: makeEvidence('fees', new Date(now).toISOString()) })),
        ),
    } as unknown as BrokerReadShape
    const executionStore = {
      ...services.executionStore,
      completeHistory: () => Effect.succeed(new Set(allFills.map((fill) => fill.fillId))),
      accountMany: () => Effect.succeed([]),
      bindings: () =>
        Effect.sync(() =>
          currentOrders
            .filter((o): o is Order & { readonly intentId: string } => o.intentId !== undefined)
            .map((o) => ({ intentId: o.intentId, clientOrderId: o.clientOrderId })),
        ),
      restrictAuthority: (reason: string) => Effect.die(new Error(`unexpected restrictAuthority: ${reason}`)),
      reconcile: (_: unknown, snapshotEffect: Effect.Effect<{ readonly reconciledAt: string; readonly fills: readonly unknown[] }, unknown>) =>
        snapshotEffect.pipe(
          Effect.map((snapshot) => {
            const at = snapshot.reconciledAt
            const account: AccountSnapshot = {
              ...baseNative.portfolio.brokerState.account,
              accountId: setup.accountId,
              observedAt: at,
            }
            const cut = makeExactBrokerCut({
              account,
              positions: currentPositions.map((p) => ({ ...p, observedAt: at })),
              orders: currentOrders.map((o) => ({ ...o, observedAt: at })),
              accountingHash: setup.accountingHash,
              observedAt: at,
            })
            return {
              snapshot,
              persisted: {
                equityFees: [],
                reentryFills: allFills,
                reconciliation: cut.report.reconciliation,
                metrics: cut.report.metrics,
                accountingHash: cut.brokerState.accountingHash,
                riskContext: {
                  tradingDate: setup.boundCycle.identity.executionSessionDate,
                  authority: {
                    schemaVersion: 'bayn.paper-authority.v1' as const,
                    generationHash,
                    maximum: Authority.Execution,
                    effective: Authority.Execution,
                    kill: KillState.Clear,
                    version: 1,
                    updatedAt: at,
                  },
                  authorityObservedAt: at,
                  unknownMutationCount: 0,
                  dailyTradedNotionalMicros: '0',
                  dayStartEquityMicros: account.equityMicros,
                  peakEquityMicros: account.equityMicros,
                },
              },
            }
          }),
        ),
    }
    const newDriver = () =>
      Result.getOrThrow(
        makeRecoveryFirstCycleDriver(
          input,
          { cycleBindingId: setup.boundCycle.identity.qualificationRunId, recordPass: () => Effect.void },
          preparation,
          setup.policy,
          { _tag: 'Mutation', executionProgram },
          () => Effect.die('unexpected buildDecision'),
          'mutation autonomous cycle loop',
        ),
      )
    const provideEnv = <A, E>(eff: Effect.Effect<A, E, never>) => eff
    const withServices = <A, E, R>(eff: Effect.Effect<A, E, R>) =>
      eff.pipe(
        Effect.provideService(BrokerRead, brokerRead),
        Effect.provideService(CycleStore, cycleStore),
        withExecutionStores(executionStore as unknown as ExecutionStores),
        withFixtureIntentStore({
          ...noProtection,
          read: (id) => Effect.sync(() => Option.fromUndefinedOr(storedIntents.get(id))),
          protectionForCycle: () => Effect.succeed([]),
          commitClosing: (intent, decision) =>
            Effect.sync(() => {
              storedIntents.set(intent.intentId, {
                intent,
                decision,
                stateVersion: 1,
                updatedAt: intent.createdAt,
              })
              return { deduplicated: false, record: storedIntents.get(intent.intentId)! }
            }),
        }),
        withFixtureMutationStore({
          latest: (intentId, op) => Effect.sync(() => mutationEvents.get(`${intentId}:${op}`)),
        }),
        Effect.provideService(WriterFence, services.writerFence),
        Effect.provideService(JevPositionStore, {
          read: () =>
            Effect.sync(() =>
              Result.getOrThrow(
                decodeJevPortfolio({
                  purpose: JevPurpose.Manage,
                  entryDecisionHash: setup.document.contentHash,
                  exitPolicy: setup.exitPolicy,
                  brokerState: makeExactBrokerCut({
                    account: {
                      ...baseNative.portfolio.brokerState.account,
                      accountId: setup.accountId,
                      observedAt: releaseAt,
                    },
                    positions: currentPositions,
                    orders: currentOrders,
                    accountingHash: setup.accountingHash,
                    observedAt: releaseAt,
                  }).brokerState,
                  protectionIntentIds: [protectionIntentId],
                  entryIntentIds: [setup.terminalEntryRecord.intent.intentId],
                  entryFills: [setup.entryFill],
                  entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
                  protectionDisposals: {
                    quantityAtoms: disposedQtyAtoms.toString(),
                    costBasisMicros: disposedCostBasisMicros,
                  },
                  exitRequestedAt: releaseAt,
                  profitExitRequested: false,
                }),
              ) as Extract<ReturnType<typeof decodeJevPortfolio> extends Result.Result<infer T, infer _E> ? T : never, { readonly purpose: JevPurpose.Manage }>,
            ),
        }),
        Effect.provideService(DecisionConstruction, {
          observe: constructObserveShadowDecision,
          execution: constructExecutionDecision,
        }),
        Effect.provide(entryInferenceFixtureLayer),
        withEmptyCandidateObservations,
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      )
    return {
      setup,
      releaseAt,
      releaseMs,
      releaseRef,
      submitted,
      boundClosures,
      replans,
      setBrokerMode: (next: 'pending' | 'exact' | 'no-admissible-cut' | 'transport') => {
        brokerMode = next
      },
      setQuoteMode: (next: 'fresh' | 'stale') => {
        quoteMode = next
      },
      setReleaseAvailable: (next: boolean) => {
        releaseAvailable = next
      },
      cancelProtectionOrders: () => {
        currentOrders = currentOrders.map((order) =>
          order.intentId === protectionIntentId ? { ...order, status: OrderStatus.Canceled } : order,
        )
      },
      getControllerState: () => controllerState,
      setControllerState: (next: ExecutionControllerState) => {
        controllerState = next
      },
      newDriver,
      withServices,
      provideEnv,
    }
  }

  test('mid-pass NO_ADMISSIBLE_CUT on active bound cycle keeps 1s retry instead of 30s backoff', async () => {
    const h = await makeBoundHarness({ initialBrokerMode: 'no-admissible-cut', initialProtectionRelease: false })
    const result = await Effect.runPromise(
      h.withServices(
        Effect.gen(function* () {
          yield* TestClock.setTime(h.releaseMs)
          const driver = yield* h.newDriver()
          return yield* advanceExecutionOnce(
            {
              controllerKey,
              epoch: 1,
              sequence: 0,
              issuedAt: yield* currentUtcInstant,
              sourceRevision,
            },
            driver,
          )
        }),
      ),
    )
    expect(result._tag).toBe('Blocked')
    expect(result.observation.result).toBe('FAILURE')
    expect(result.nextDelayMs).toBe(1_000)
  })

  test('restart recovery after CLOSE_QUOTE_PENDING constructs a fresh driver and submits exactly one valid close', async () => {
    const h = await makeBoundHarness({ initialBrokerMode: 'pending', initialQuoteMode: 'stale' })
    await Effect.runPromise(
      h.withServices(
        Effect.gen(function* () {
          yield* TestClock.setTime(h.releaseMs)
          const driverBeforeRestart = yield* h.newDriver()
          for (let i = 0; i < 3; i += 1) {
            const wait = yield* advanceExecutionOnce(
              {
                controllerKey,
                epoch: 1,
                sequence: h.getControllerState().nextSequence,
                issuedAt: yield* currentUtcInstant,
                sourceRevision,
              },
              driverBeforeRestart,
            )
            expect(wait.observation).toMatchObject({ result: 'SUCCESS', waitReason: 'BROKER_OBSERVATION_PENDING' })
            h.setControllerState(
              Result.getOrThrow(
                completeExecutionControllerTick(
                  h.getControllerState(),
                  { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: h.getControllerState().nextSequence },
                  { completedAt: yield* currentUtcInstant, observation: wait.observation, outcome: toTickOutcome(wait) },
                  sourceRevision,
                ),
              ),
            )
            yield* TestClock.adjust(1_000)
          }
          const releaseWait = yield* advanceExecutionOnce(
            {
              controllerKey,
              epoch: 1,
              sequence: h.getControllerState().nextSequence,
              issuedAt: yield* currentUtcInstant,
              sourceRevision,
              protectionRelease: h.releaseRef,
            },
            driverBeforeRestart,
          )
          expect(releaseWait.observation).toMatchObject({ result: 'SUCCESS', waitReason: 'CLOSE_QUOTE_PENDING' })
          h.setControllerState({
            ...h.getControllerState(),
            lastProtectionRelease: { ...h.releaseRef, sequence: h.getControllerState().nextSequence },
          })
          h.setControllerState(
            Result.getOrThrow(
              completeExecutionControllerTick(
                h.getControllerState(),
                { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: h.getControllerState().nextSequence },
                { completedAt: yield* currentUtcInstant, observation: releaseWait.observation, outcome: toTickOutcome(releaseWait) },
                sourceRevision,
              ),
            ),
          )
          expect(h.getControllerState().nextDueAt! < h.setup.holdDueAt).toBe(true)

          // Fresh driver instance simulates process restart with empty in-memory cadence/tracker state.
          h.setQuoteMode('fresh')
          yield* TestClock.adjust(250)
          const restartedDriver = yield* h.newDriver()
          const afterRestart = yield* advanceExecutionOnce(
            {
              controllerKey,
              epoch: 1,
              sequence: h.getControllerState().nextSequence,
              issuedAt: yield* currentUtcInstant,
              sourceRevision,
              protectionRelease: h.getControllerState().lastProtectionRelease!,
            },
            restartedDriver,
          )
          expect(afterRestart.observation).toMatchObject({
            result: 'SUCCESS',
            waitReason: 'POST_MUTATION_RECONCILIATION',
          })
          yield* advanceExecutionOnce(
            {
              controllerKey,
              epoch: 1,
              sequence: h.getControllerState().nextSequence + 1,
              issuedAt: yield* currentUtcInstant,
              sourceRevision,
              protectionRelease: h.getControllerState().lastProtectionRelease!,
            },
            restartedDriver,
          )
        }),
      ),
    )
    expect(h.submitted).toHaveLength(1)
    expect(h.boundClosures).toHaveLength(1)
  })

  test('partial protective-stop fill invalidating readProtectionClose falls back to EXACT reconciliation and closes only residual shares', async () => {
    const setup = await prepareBoundPosition()
    const fullQty = BigInt(setup.openPosition.quantityAtoms)
    const residualQty = (fullQty / 2n).toString()
    const h = await makeBoundHarness({
      initialPositionQty: residualQty,
      initialBrokerMode: 'exact',
      initialQuoteMode: 'stale',
      initialProtectionRelease: false,
    })
    await Effect.runPromise(
      h.withServices(
        Effect.gen(function* () {
          yield* TestClock.setTime(h.releaseMs)
          const driver = yield* h.newDriver()
          const outcome = yield* advanceExecutionOnce(
            {
              controllerKey,
              epoch: 1,
              sequence: 0,
              issuedAt: yield* currentUtcInstant,
              sourceRevision,
              protectionRelease: h.releaseRef,
            },
            driver,
          )
          expect(outcome.observation).toMatchObject({
            result: 'SUCCESS',
            waitReason: 'POST_MUTATION_RECONCILIATION',
          })
        }),
      ),
    )
    expect(h.submitted).toHaveLength(1)
    expect(h.submitted[0]?.protectionClose).toBe(false)
    expect(h.submitted[0]?.quantityAtoms).toBe(residualQty)
  })

  test('partial close fill hitting ObservationPending retries in 1s and replans only residual shares on fresh EXACT cut', async () => {
    const setup = await prepareBoundPosition()
    const fullQty = BigInt(setup.openPosition.quantityAtoms)
    const residualQty = (fullQty / 2n).toString()
    const observedAt = new Date(Date.parse(setup.holdDueAt) - 25_000).toISOString()
    const closeWindow = {
      startAt: new Date(Date.parse(observedAt) - 1_000).toISOString(),
      submitCutoffAt: new Date(Date.parse(observedAt) + 60_000).toISOString(),
      expiresAt: new Date(Date.parse(observedAt) + 120_000).toISOString(),
    }
    const intentTarget = setup.document.targetPlan.intentTargets[0]!
    const deltaRisk = setup.document.deltaRisk[0]!
    const partialCloseIntent: Intent = {
      ...setup.terminalEntryRecord.intent,
      intentId: '5'.repeat(64),
      clientOrderId: 'partial-close-client-1',
      side: setup.exitSide,
      state: IntentState.Terminal,
      terminalOutcome: TerminalOutcome.Canceled,
    }
    const closeDocument: ExecutionDecisionDocument = {
      ...setup.document,
      orderedIntentIds: [partialCloseIntent.intentId],
      targetPlan: {
        ...setup.document.targetPlan,
        intentTargets: [{ ...intentTarget, side: setup.exitSide }],
      } as ExecutionDecisionDocument['targetPlan'],
      deltaRisk: [{ ...deltaRisk }],
    }
    const existingClosure = Result.getOrThrow(
      makeExecutionCycleClosure({
        schemaVersion: legacyCycleClosureSchemaVersion,
        cycleId: setup.boundCycle.identity.cycleId,
        entryDecisionHash: setup.document.contentHash,
        document: closeDocument,
        createdAt: observedAt,
        expiresAt: closeWindow.expiresAt,
      }),
    )
    const h = await makeBoundHarness({
      initialPositionQty: residualQty,
      initialBrokerMode: 'pending',
      initialQuoteMode: 'stale',
      initialProtectionRelease: false,
      stagedOrStoredClosure: existingClosure,
      extraIntent: {
        intent: partialCloseIntent,
        decision: deltaRisk.evaluation.decision,
        stateVersion: 4,
        updatedAt: observedAt,
      },
    })
    await Effect.runPromise(
      h.withServices(
        Effect.gen(function* () {
          yield* TestClock.setTime(h.releaseMs)
          const driver = yield* h.newDriver()
          const pendingPass = yield* advanceExecutionOnce(
            {
              controllerKey,
              epoch: 1,
              sequence: 0,
              issuedAt: yield* currentUtcInstant,
              sourceRevision,
            },
            driver,
          )
          expect(pendingPass.observation).toMatchObject({
            result: 'SUCCESS',
            waitReason: 'BROKER_OBSERVATION_PENDING',
          })
          expect(pendingPass.nextDelayMs).toBe(1_000)

          h.setBrokerMode('exact')
          h.setQuoteMode('fresh')
          yield* TestClock.adjust(1_000)
          const replanPass = yield* advanceExecutionOnce(
            {
              controllerKey,
              epoch: 1,
              sequence: 1,
              issuedAt: yield* currentUtcInstant,
              sourceRevision,
            },
            driver,
          )
          expect(replanPass.observation).toMatchObject({
            result: 'SUCCESS',
            waitReason: 'POST_MUTATION_RECONCILIATION',
          })
        }),
      ),
    )
    expect(h.replans).toHaveLength(1)
    expect(h.submitted).toHaveLength(1)
    expect(h.submitted[0]?.quantityAtoms).toBe(residualQty)
  })

  test('CLOSE_QUOTE_PENDING clears cached pre-release transport failure so canonical BrokerObservation reconciles immediately', async () => {
    const h = await makeBoundHarness({ initialBrokerMode: 'transport', initialQuoteMode: 'stale' })
    await Effect.runPromise(
      h.withServices(
        Effect.gen(function* () {
          yield* TestClock.setTime(h.releaseMs)
          const driver = yield* h.newDriver()
          const failedPreflight = yield* advanceExecutionOnce(
            {
              controllerKey,
              epoch: 1,
              sequence: 0,
              issuedAt: yield* currentUtcInstant,
              sourceRevision,
            },
            driver,
          )
          expect(failedPreflight._tag).toBe('Blocked')
          expect(failedPreflight.observation).toMatchObject({ result: 'FAILURE', operation: 'reconcile' })
          expect(failedPreflight.nextDelayMs).toBe(30_000)

          yield* TestClock.adjust(250)
          const releaseWait = yield* advanceExecutionOnce(
            {
              controllerKey,
              epoch: 1,
              sequence: 1,
              issuedAt: yield* currentUtcInstant,
              sourceRevision,
              protectionRelease: h.releaseRef,
            },
            driver,
          )
          expect(releaseWait._tag).toBe('Waiting')
          expect(releaseWait.observation).toMatchObject({
            result: 'SUCCESS',
            recoveryAction: 'WAITING',
            waitReason: 'CLOSE_QUOTE_PENDING',
          })

          // Canonical BrokerObservation arrives within 250ms (well inside the 30s transport backoff).
          // Because CLOSE_QUOTE_PENDING cleared cadence, the fallback pass reconciles EXACT instead of replaying the stale failure.
          h.setBrokerMode('exact')
          h.cancelProtectionOrders()
          yield* TestClock.adjust(250)
          const fallbackClose = yield* advanceExecutionOnce(
            {
              controllerKey,
              epoch: 1,
              sequence: 2,
              issuedAt: yield* currentUtcInstant,
              sourceRevision,
            },
            driver,
          )
          expect(fallbackClose._tag).toBe('Waiting')
          expect(fallbackClose.observation).toMatchObject({
            result: 'SUCCESS',
            recoveryAction: 'WAITING',
            waitReason: 'POST_MUTATION_RECONCILIATION',
          })
        }),
      ),
    )
    expect(h.submitted).toHaveLength(1)
    expect(h.boundClosures).toHaveLength(1)
  })
})
