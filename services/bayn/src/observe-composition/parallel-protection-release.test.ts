import { describe, expect, test } from 'bun:test'
import { Cause, Deferred, Effect, Exit, Logger, Option, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { MutationOperation } from '../broker/alpaca-mutations/model'
import { BrokerRead, MarketCalendarObservationSchema, type BrokerReadShape } from '../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { BrokerEnvironment } from '../broker/identity'
import { makeRuntimeProvenanceResult } from '../contracts'
import { makeCycleExecutionPolicyFromModel } from '../cycle/construction'
import { AutonomousCycleSchema, CycleState, type AutonomousCycle } from '../cycle/model'
import { makeIntradayCycleDraft } from '../cycle/runner/calendar-decisions'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { CycleRunnerError, type CycleRunContext } from '../cycle/runner/model'
import { attachCycleDecisionStoreEvidence } from '../cycle/store/decision-contract'
import { CycleStore, CycleStoreError, type CycleStoreShape } from '../cycle/store/model'
import {
  AccountStatus,
  Authority,
  intentPlanSchemaVersion,
  IntentState,
  KillState,
  OrderSide,
  OrderStatus,
  OrderType,
  ReconciliationStatus,
  RiskDecisionSchema,
  RiskOutcome,
  TerminalOutcome,
  TimeInForce,
  type Intent,
  type Order,
  type Position,
} from '../execution/contracts'
import { IntentStoreError, planExecutionIntent, type StoredIntent } from '../execution/intents/domain'
import { legacyRiskDecisionSchemaVersion, legacyRiskStateSchemaVersion } from '../execution/legacy-wire'
import { MutationEventType, type MutationEvent } from '../execution/mutations/model'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { WriterFence } from '../execution/writer-fence'
import { bindCycleExecutionSession } from '../execution-session'
import { BaynFeatureFlagsStatic } from '../feature-flags/service'
import { canonicalHashV1Result } from '../hash'
import { JevClient } from '../jev/client'
import { authenticateJevResponse, decodeJevResponse, jevModel, prepareJevRequest } from '../jev/contract'
import { JevExitReason, type JevExitTarget } from '../jev/exit'
import {
  JEV_EXIT_ADVICE_QUESTION_NAMES,
  JevExitAdviceStore,
  type JevExitAdvicePositionHistory,
  type JevExitAdviceStoreRecordOutcomeInput,
} from '../jev/exit-advice'
import { jevPositionExitPolicy } from '../jev/exit-policy'
import { v58SafetyTakeProfitBps } from '../jev/v47-equity-policy'
import { nativeJevCycleDraft } from '../jev/native.test-support'
import { decodeJevPortfolio, JevPositionStore, JevPurpose } from '../jev/portfolio'
import { candidateJevProtocolV61Document, candidateJevProtocolV61Identity, decodeJevProtocol } from '../jev/protocol'
import { defaultXenonIntradayCorePolicy } from '../strategy/xenon-intraday-core/policy'
import type { IntradayMarketDataService } from '../market-data/intraday/model'
import { regularEquitySessions } from '../market-hours'
import { quantityScale } from '../quantity'
import type { ReconciliationPassResult } from '../reconciler'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { IsoDateSchema } from '../schemas'
import type { ExecutionDecisionDocument } from '../shadow-decision-contract'
import { activeStrategyName, makeJevStrategyRuntime } from '../strategy'
import type { FundedEntryExitPlan } from '../strategy/funded-exit-plan'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { TargetPlanStatus } from '../target-planner/model'
import {
  cycleStoreFixture,
  withFixtureIntentStore,
  withFixtureMutationStore,
} from '../testing/execution-stores.test-support'
import { provenance } from '../testing/runtime-fixtures'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { utcInstantFromEpochMillis } from '../time'
import { CandidateObservationStore } from './candidate-observation'
import { runRecoveryFirstCyclePass } from './execution-cycle/recovery-pass'
import {
  accountId,
  generationHash,
  makeExactReconciliationServices,
  provideJevTestServices,
  withExecutionStores,
} from './observe-composition-harness.test-support'
import {
  advancePositionProtection,
  dispatchProtectionCancelBatch,
  makeProtectionCancelBatchCollector,
  MAX_CONCURRENT_PROTECTION_RELEASES,
  MAX_PASS_OPTIONAL_EXIT_CONSULTATION_BUDGET_MS,
} from './position-protection-interpreter'

const unexpected = () => Effect.die(new Error('unexpected test call'))
const isoDate = (value: string): typeof IsoDateSchema.Type => Schema.decodeUnknownSync(IsoDateSchema)(value)
const sh = (n: number): bigint => BigInt(n) * quantityScale
const priceWithBps = (priceMicros: bigint, bps: number): bigint => (priceMicros * BigInt(10_000 + bps)) / 10_000n

const v61 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV61Document))
const v61Strategy = makeJevStrategyRuntime(
  candidateJevProtocolV61Document,
  Result.getOrThrow(
    makeRuntimeProvenanceResult({
      ...provenance,
      strategy: {
        name: activeStrategyName,
        behaviorHash: candidateJevProtocolV61Identity.behaviorHash,
        parameterHash: candidateJevProtocolV61Identity.parameterHash,
        parameterSchemaVersion: candidateJevProtocolV61Identity.schemaVersion,
      },
    }),
  ),
)

const sessionDate = isoDate('2026-09-04')
const calendar = Schema.decodeUnknownSync(MarketCalendarObservationSchema)(
  Result.getOrThrow(
    normalizeMarketCalendarResult(
      [{ session_open: '0400', session_close: '2000', date: sessionDate, open: '09:30', close: '16:00' }],
      { start: sessionDate, end: sessionDate },
    ),
  ),
)
const regularSession = regularEquitySessions(calendar)[0]!
const basePolicy = Result.getOrThrow(strategyExecutionRiskPolicy(accountId, v61Strategy, BrokerEnvironment.Sandbox))
const policyHash = Result.getOrThrow(canonicalHashV1Result(basePolicy))
const executionPolicy = Result.getOrThrow(makeCycleExecutionPolicyFromModel(v61.executionModel))
const baseDraft = nativeJevCycleDraft(candidateJevProtocolV61Document, calendar, accountId, generationHash)

const symbolsFour = ['NVDA', 'MSFT', 'AAPL', 'META'] as const
const entryPriceBySymbol: Readonly<Record<string, bigint>> = {
  NVDA: 120_000_000n,
  MSFT: 420_000_000n,
  AAPL: 220_000_000n,
  META: 520_000_000n,
}

const makeExactRecon = (
  observedAt: string,
  positions: readonly Position[],
  orders: readonly Order[],
): ReconciliationPassResult => {
  const account = {
    schemaVersion: 'bayn.paper-account-snapshot.v2' as const,
    cryptoFeeTier: null,
    accountId,
    status: AccountStatus.Active,
    currency: 'USD' as const,
    cashMicros: '500000000000',
    equityMicros: '500000000000',
    buyingPowerMicros: '500000000000',
    observedAt,
  }
  const accountingHash = 'e'.repeat(64)
  const sortedOrders = orders.toSorted((a, b) => a.brokerOrderId.localeCompare(b.brokerOrderId))
  const stateHash = Result.getOrThrow(
    reconciledStateHash({
      account,
      positions,
      positionsObservedAt: observedAt,
      orders: sortedOrders,
      ordersObservedAt: observedAt,
      accountingHash,
    }),
  )
  const reconciliation = {
    schemaVersion: 'bayn.paper-reconciliation.v1' as const,
    reconciliationId: Result.getOrThrow(canonicalHashV1Result({ observedAt, stateHash })),
    accountId,
    expectedHash: stateHash,
    observedHash: stateHash,
    contentHash: Result.getOrThrow(canonicalHashV1Result({ stateHash, observedAt })),
    status: ReconciliationStatus.Exact,
    discrepancies: [],
    reconciledAt: observedAt,
  }
  return {
    report: {
      schemaVersion: 'bayn.paper-reconciliation-report.v1' as const,
      reconciliation,
      metrics: { accountingExact: true, orderCount: sortedOrders.length, fillCount: 0, discrepancyCount: 0 },
    },
    brokerState: {
      account,
      positions,
      positionsObservedAt: observedAt,
      orders: sortedOrders,
      ordersObservedAt: observedAt,
      reconciliation,
      accountingHash,
      unknownOrderCount: 0,
    },
    riskContext: {
      tradingDate: sessionDate,
      unknownMutationCount: 0,
      dailyTradedNotionalMicros: '0',
      dayStartEquityMicros: '500000000000',
      peakEquityMicros: '500000000000',
      authority: {
        schemaVersion: 'bayn.paper-authority.v1' as const,
        generationHash,
        maximum: Authority.Execution,
        effective: Authority.Execution,
        kill: KillState.Clear,
        version: 1,
        updatedAt: observedAt,
      },
      authorityObservedAt: observedAt,
    },
  } as unknown as ReconciliationPassResult
}

const makePlan = (symbol: string, shares: number, entryAt: string, xenonTag?: 'P2_MID_SEMI'): FundedEntryExitPlan => {
  const entryMicros = entryPriceBySymbol[symbol] ?? 100_000_000n
  const stopPriceMicros = priceWithBps(entryMicros, -150)
  const stopLimitPriceMicros = priceWithBps(stopPriceMicros, -20)
  const profitLimitPriceMicros = priceWithBps(entryMicros, v58SafetyTakeProfitBps)
  const sourceEndMs = Math.floor(Date.parse(entryAt) / 60_000) * 60_000
  const sourceEndAt = new Date(sourceEndMs).toISOString()
  const sourceStartAt = new Date(sourceEndMs - 30 * 60_000).toISOString()
  return {
    schemaVersion: 'bayn.jev-funded-exit-plan.v4',
    maximumQuantityAtoms: sh(shares).toString(),
    acquisitionCostMicros: (BigInt(shares) * entryMicros).toString(),
    estimatedStopNetMicros: (BigInt(shares) * stopLimitPriceMicros).toString(),
    estimatedTargetNetMicros: (BigInt(shares) * profitLimitPriceMicros).toString(),
    levels: {
      schemaVersion: 'bayn.jev-strategy-exit-plan.v4',
      rule: 'source-anchored-complete-plan',
      proposalId: Result.getOrThrow(canonicalHashV1Result({ symbol, entryAt, xenonTag: xenonTag ?? null })),
      source:
        xenonTag === undefined
          ? {
              setup: 'SUPPORT_RECOVERY',
              supportBarId: `${symbol}-support`,
              resistanceBarId: `${symbol}-resistance`,
              targetBasis: 'OBSERVED_RESISTANCE',
            }
          : {
              setup: 'XENON_V2D',
              tag: xenonTag,
              targetBasis: 'PROTECTIVE_BRACKET',
            },
      symbol,
      sourceStartAt,
      sourceEndAt,
      maximumHoldingMinutes:
        xenonTag === 'P2_MID_SEMI' ? defaultXenonIntradayCorePolicy.p2MidHoldMinutes : v61.maximumHoldingMinutes,
      maximumEntryPriceMicros: entryMicros.toString(),
      stopPriceMicros: stopPriceMicros.toString(),
      stopLimitPriceMicros: stopLimitPriceMicros.toString(),
      profitLimitPriceMicros: profitLimitPriceMicros.toString(),
    },
  } as FundedEntryExitPlan
}

interface SymbolCycleFixture {
  readonly symbol: string
  readonly cycle: AutonomousCycle
  readonly document: ExecutionDecisionDocument
  readonly entryIntent: Intent
  readonly storedIntent: StoredIntent
  readonly submitEvent: MutationEvent
  readonly position: Position
  readonly parentOrder: Order
  readonly profitOrder: Order
  readonly stopOrder: Order
  readonly exitPolicy: ReturnType<typeof jevPositionExitPolicy>
}

const buildSymbolCycleFixture = async (options: {
  readonly symbol: string
  readonly nonce: number
  readonly entryAt: string
  readonly observedAt: string
  readonly shares?: number
  readonly xenonTag?: 'P2_MID_SEMI'
  readonly includeOpenBracket?: boolean
}): Promise<SymbolCycleFixture> => {
  const shares = options.shares ?? 10
  const qtyAtoms = sh(shares)
  const entryMicros = entryPriceBySymbol[options.symbol] ?? 100_000_000n
  const plan = makePlan(options.symbol, shares, options.entryAt, options.xenonTag)
  const exitPolicy = jevPositionExitPolicy(v61, { [options.symbol]: plan })
  const cycleDraft = Result.getOrThrow(
    makeIntradayCycleDraft(
      {
        cycleBindingId: baseDraft.identity.qualificationRunId,
        strategyName: 'jev',
        strategyProtocolHash: baseDraft.identity.strategyProtocolHash,
        accountId,
        executionPolicy,
      },
      calendar,
      regularSession,
      options.nonce,
    ),
  )
  const decisionHash = Result.getOrThrow(
    canonicalHashV1Result({ symbol: options.symbol, nonce: options.nonce, entryAt: options.entryAt }),
  )
  const cycle = Schema.decodeUnknownSync(AutonomousCycleSchema)({
    ...cycleDraft,
    bindings: { snapshotId: 'd'.repeat(64), decisionHash },
    state: CycleState.Active,
    stateVersion: 3,
    createdAt: options.entryAt,
    updatedAt: options.entryAt,
  })
  const baseRecon = makeExactRecon(options.entryAt, [], [])
  const executionSession = Result.getOrThrow(
    bindCycleExecutionSession({
      cycle,
      executionSessionDate: cycle.identity.executionSessionDate,
      calendar,
      executionModel: v61.executionModel,
      planningBrokerState: {
        observedAt: options.entryAt,
        contentHash: baseRecon.brokerState.reconciliation.contentHash,
      },
    }),
  )
  const entryIntentBase = await Effect.runPromise(
    planExecutionIntent(
      {
        schemaVersion: intentPlanSchemaVersion,
        strategyName: 'jev',
        cycleId: cycle.identity.cycleId,
        decisionHash,
        policyHash,
        accountId,
        symbol: options.symbol,
        side: OrderSide.Buy,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: qtyAtoms.toString(),
        limitPriceMicros: entryMicros.toString(),
        notionalLimitMicros: (BigInt(shares) * entryMicros).toString(),
        protection: {
          _tag: 'Bracket',
          stopPriceMicros: plan.levels.stopPriceMicros,
          stopLimitPriceMicros: plan.levels.stopLimitPriceMicros,
          profitLimitPriceMicros: plan.levels.profitLimitPriceMicros,
        },
        createdAt: options.entryAt,
      },
      { authority: baseRecon.riskContext.authority! },
    ),
  )
  const decisionMaterial = {
    schemaVersion: legacyRiskDecisionSchemaVersion,
    intentId: entryIntentBase.intentId,
    outcome: RiskOutcome.Approved,
    reasonCodes: [] as const,
    decidedAt: options.entryAt,
    expiresAt: utcInstantFromEpochMillis(Date.parse(options.entryAt) + 60_000),
    policyHash,
    inputHash: '2'.repeat(64),
  }
  const decisionId = Result.getOrThrow(canonicalHashV1Result(decisionMaterial))
  const entryDecision = Schema.decodeUnknownSync(RiskDecisionSchema)({
    ...decisionMaterial,
    decisionId,
  })
  const entryIntent: Intent = {
    ...entryIntentBase,
    state: IntentState.Terminal,
    terminalOutcome: TerminalOutcome.Filled,
    riskDecisionId: decisionId,
  }
  const storedIntent: StoredIntent = {
    intent: entryIntent,
    decision: entryDecision,
    stateVersion: 4,
    updatedAt: options.entryAt,
  }
  const parentBrokerOrderId = `${options.symbol.toLowerCase()}-${options.nonce}-parent`
  const profitBrokerOrderId = `${options.symbol.toLowerCase()}-${options.nonce}-tp`
  const stopBrokerOrderId = `${options.symbol.toLowerCase()}-${options.nonce}-sl`
  const submitEvent: MutationEvent = {
    schemaVersion: 'bayn.paper-mutation-event.v1',
    eventId: Result.getOrThrow(canonicalHashV1Result({ intentId: entryIntent.intentId, kind: 'submit' })),
    mutationId: Result.getOrThrow(canonicalHashV1Result({ intentId: entryIntent.intentId, kind: 'mutation' })),
    intentId: entryIntent.intentId,
    sequence: 1,
    operation: MutationOperation.Submit,
    eventType: MutationEventType.SubmitAccepted,
    requestHash: '3'.repeat(64),
    consistencyDelayMs: 0,
    brokerOrderId: parentBrokerOrderId,
    occurredAt: options.entryAt,
  }
  const parentOrder: Order = {
    schemaVersion: 'bayn.order.v3',
    accountId,
    brokerOrderId: parentBrokerOrderId,
    clientOrderId: entryIntent.clientOrderId,
    intentId: entryIntent.intentId,
    symbol: options.symbol,
    side: OrderSide.Buy,
    orderType: OrderType.Limit,
    timeInForce: TimeInForce.Day,
    quantityAtoms: qtyAtoms.toString(),
    filledQuantityAtoms: qtyAtoms.toString(),
    limitPriceMicros: entryMicros.toString(),
    status: OrderStatus.Filled,
    observedAt: options.observedAt,
  }
  const profitOrder: Order = {
    schemaVersion: 'bayn.order.v3',
    accountId,
    brokerOrderId: profitBrokerOrderId,
    clientOrderId: `${entryIntent.clientOrderId}-tp`,
    intentId: entryIntent.intentId,
    parentBrokerOrderId,
    symbol: options.symbol,
    side: OrderSide.Sell,
    orderType: OrderType.Limit,
    timeInForce: TimeInForce.Day,
    quantityAtoms: qtyAtoms.toString(),
    filledQuantityAtoms: '0',
    limitPriceMicros: plan.levels.profitLimitPriceMicros,
    status: OrderStatus.New,
    observedAt: options.observedAt,
  }
  const stopOrder: Order = {
    schemaVersion: 'bayn.order.v3',
    accountId,
    brokerOrderId: stopBrokerOrderId,
    clientOrderId: `${entryIntent.clientOrderId}-sl`,
    intentId: entryIntent.intentId,
    parentBrokerOrderId,
    symbol: options.symbol,
    side: OrderSide.Sell,
    orderType: OrderType.StopLimit,
    timeInForce: TimeInForce.Day,
    quantityAtoms: qtyAtoms.toString(),
    filledQuantityAtoms: '0',
    stopPriceMicros: plan.levels.stopPriceMicros,
    limitPriceMicros: plan.levels.stopLimitPriceMicros,
    status: OrderStatus.Pending,
    observedAt: options.observedAt,
  }
  const valueMicros = ((qtyAtoms * entryMicros) / quantityScale).toString()
  const position: Position = {
    schemaVersion: 'bayn.position.v2',
    accountId,
    symbol: options.symbol,
    quantityAtoms: qtyAtoms.toString(),
    averageEntryPriceMicros: entryMicros.toString(),
    costBasisMicros: valueMicros,
    marketPriceMicros: entryMicros.toString(),
    marketValueMicros: valueMicros,
    unrealizedPnlMicros: '0',
    observedAt: options.observedAt,
  }
  const { unknownOrderCount: _u, ...baseRiskState } = baseRecon.brokerState
  const rawDocument = {
    mode: Authority.Execution,
    contentHash: decisionHash,
    createdAt: options.entryAt,
    submissionCutoffAt: cycle.window.submissionCutoffAt,
    expiresAt: cycle.window.submissionCutoffAt,
    orderedIntentIds: [entryIntent.intentId],
    bindings: {
      cycleId: cycle.identity.cycleId,
      qualificationRunId: cycle.identity.qualificationRunId,
      accountId,
      strategyProtocolHash: cycle.identity.strategyProtocolHash,
      authorityGenerationHash: generationHash,
      strategyDecisionHash: decisionHash,
      policyHash,
      snapshotId: 'd'.repeat(64),
      snapshotContentHash: 'e'.repeat(64),
      snapshotFinalizedAt: options.entryAt,
      decisionMarketData: {
        rangeEndAt: plan.levels.sourceEndAt,
      },
    },
    executionSession,
    targetPlan: {
      status: TargetPlanStatus.Planned,
      targets: [
        {
          symbol: options.symbol,
          side: OrderSide.Buy,
          quantityAtoms: qtyAtoms.toString(),
          referencePriceMicros: entryMicros.toString(),
        },
      ],
      intentTargets: [
        {
          strategyName: 'jev',
          cycleId: cycle.identity.cycleId,
          decisionHash,
          policyHash,
          accountId,
          symbol: options.symbol,
          side: OrderSide.Buy,
          orderType: OrderType.Limit,
          timeInForce: TimeInForce.Day,
          quantityAtoms: qtyAtoms.toString(),
        },
      ],
    },
    strategyDecision: {
      schemaVersion: 'bayn.jev-entry-target.v7',
      exitPolicy,
      evidence: {
        observation: {
          protocol: v61,
          manifest: {
            rangeEndAt: plan.levels.sourceEndAt,
          },
        },
      },
    },
    deltaRisk: [
      {
        intentId: entryIntent.intentId,
        notionalLimitMicros: entryIntent.notionalLimitMicros,
        limitPriceMicros: entryIntent.limitPriceMicros,
        protection: entryIntent.protection,
        facts: {
          state: {
            schemaVersion: legacyRiskStateSchemaVersion,
            ...baseRiskState,
            executionSession,
          },
        },
        evaluation: { decision: entryDecision },
      },
    ],
  } as unknown as ExecutionDecisionDocument
  const attached = attachCycleDecisionStoreEvidence(rawDocument, {
    executionCompletionEvidenceMatches: true,
    executionGenerationIsSuperseded: false,
  })
  if (attached.mode !== Authority.Execution) {
    throw new Error('Expected execution decision document')
  }
  const document = attached
  return {
    symbol: options.symbol,
    cycle,
    document,
    entryIntent,
    storedIntent,
    submitEvent,
    position,
    parentOrder,
    profitOrder,
    stopOrder,
    exitPolicy,
  }
}

const makeFreshCancelReceipt = (intentId: string, brokerOrderId: string, observedAt: string) => ({
  _tag: 'Accepted' as const,
  phase: 'Fresh' as const,
  receipt: {
    command: {
      intentId,
      accountId,
      brokerOrderId,
      requestedAt: observedAt,
    },
    requestHash: Result.getOrThrow(canonicalHashV1Result({ operation: MutationOperation.Cancel, brokerOrderId })),
    evidence: {
      requestId: `req-${brokerOrderId}`,
      status: 204,
      contentHash: Result.getOrThrow(canonicalHashV1Result(null)),
      observedAt,
    },
  },
})

const makeQuoteMarketData = (observedAt: string): IntradayMarketDataService => ({
  check: Effect.void,
  verifyReference: () => Effect.die(new Error('unexpected verifyReference')),
  loadSnapshot: (query) =>
    Effect.sync(() => {
      const raw = makeIntradayMomentumTestSnapshot(
        v61,
        { ...query, archiveWatermarks: [] },
        Object.fromEntries(symbolsFour.map((s) => [s, 0])),
      )
      return streamingFixtureFromRaw(
        {
          ...raw,
          quotes: raw.quotes.map((quote) => {
            const entryPx = Number(entryPriceBySymbol[quote.symbol] ?? 100_000_000n) / 1_000_000
            return {
              ...quote,
              feed: 'iex' as const,
              bidPrice: entryPx - 0.01,
              askPrice: entryPx + 0.01,
              bidSize: 500,
              askSize: 500,
              eventAt: observedAt,
              ingestedAt: observedAt,
            }
          }),
        },
        query,
      ).snapshot
    }),
})

describe('parallel multi-symbol phase and EOD protection releases', () => {
  test('4-symbol multi-cycle EOD flatten dispatches protective bracket releases for all 4 distinct symbols concurrently in a single pass', async () => {
    const entryAt = '2026-09-04T15:00:02.000Z'
    // 15:56 ET (19:56 UTC) is inside the 5-minute EOD close window (regular close 20:00 UTC).
    const eodAt = '2026-09-04T19:56:00.000Z'
    const fixtures = await Promise.all(
      symbolsFour.map((symbol, index) =>
        buildSymbolCycleFixture({ symbol, nonce: index + 1, entryAt, observedAt: eodAt }),
      ),
    )
    const recon = makeExactRecon(
      eodAt,
      fixtures.map((fx) => fx.position),
      fixtures.flatMap((fx) => [fx.parentOrder, fx.profitOrder, fx.stopOrder]),
    )
    const byCycleId = new Map(fixtures.map((fx) => [fx.cycle.identity.cycleId, fx]))
    const byIntentId = new Map(fixtures.map((fx) => [fx.entryIntent.intentId, fx]))

    // 4-way concurrency barrier: only releases once all 4 distinct symbols are in-flight simultaneously.
    const allFourInFlight = Deferred.makeUnsafe<void>()
    let inFlight = 0
    let maxConcurrentInFlight = 0
    const canceledSymbols: string[] = []
    const canceledOrderIds: string[] = []

    const services = makeExactReconciliationServices(Authority.Execution)
    const cycleStore: CycleStoreShape = cycleStoreFixture({
      readDecisionDocument: (id) => {
        const fx = byCycleId.get(id)
        return Effect.succeed(fx === undefined ? Option.none() : Option.some(fx.document))
      },
      readUnfinished: () => Effect.succeed(fixtures.map((fx) => fx.cycle)),
      readOldestUnfinished: () => Effect.succeed(Option.some(fixtures[0]!.cycle)),
    })
    const broker: BrokerReadShape = {
      ...services.brokerRead,
      marketCalendar: () =>
        Effect.succeed({
          value: calendar,
          evidence: { requestId: 'cal', status: 200, contentHash: 'f'.repeat(64), observedAt: eodAt },
        }),
    }
    const context: CycleRunContext = {
      cycleBindingId: baseDraft.identity.qualificationRunId,
      accountId,
      strategyName: 'jev',
      strategyProtocolHash: baseDraft.identity.strategyProtocolHash,
      executionPolicy,
      nextEntryWindowReadiness: () => Effect.succeed(Option.none()),
      buildDecision: unexpected,
      buildDecisionEvidence: unexpected,
    }

    const result = await Effect.runPromise(
      TestClock.setTime(Date.parse(eodAt)).pipe(
        Effect.andThen(
          runRecoveryFirstCyclePass(
            {
              accountId,
              authorityGenerationHash: generationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy: v61Strategy,
              intradayMarketData: makeQuoteMarketData(eodAt),
            },
            basePolicy,
            context,
            { read: Effect.succeed(recon), refresh: Effect.succeed(recon) },
            {
              _tag: 'Mutation',
              executionProgram: {
                cancelProtectionOrder: (intentId: string, brokerOrderId: string) =>
                  Effect.gen(function* () {
                    const fx = byIntentId.get(intentId)!
                    inFlight += 1
                    maxConcurrentInFlight = Math.max(maxConcurrentInFlight, inFlight)
                    canceledSymbols.push(fx.symbol)
                    canceledOrderIds.push(brokerOrderId)
                    if (inFlight === symbolsFour.length) {
                      yield* Deferred.succeed(allFourInFlight, undefined)
                    }
                    yield* Deferred.await(allFourInFlight)
                    inFlight -= 1
                    return makeFreshCancelReceipt(intentId, brokerOrderId, eodAt)
                  }),
              } as never,
            },
            recon,
            { cycles: fixtures.map((fx) => fx.cycle) },
          ),
        ),
        Effect.provideService(BrokerRead, broker),
        Effect.provideService(CycleStore, cycleStore),
        Effect.provideService(CandidateObservationStore, {
          record: () => unexpected(),
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
        }),
        withExecutionStores(services.executionStore),
        withFixtureIntentStore({
          read: (id) => Effect.succeed(Option.fromUndefinedOr(byIntentId.get(id)?.storedIntent)),
          protectionForCycle: (cycleId) => {
            const fx = byCycleId.get(cycleId)
            return Effect.succeed(fx === undefined ? [] : [fx.storedIntent])
          },
        }),
        withFixtureMutationStore({
          latest: (id, op) =>
            Effect.succeed(op === MutationOperation.Submit ? byIntentId.get(id)?.submitEvent : undefined),
        }),
        Effect.provideService(WriterFence, services.writerFence),
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(maxConcurrentInFlight).toBe(4)
    expect(canceledSymbols.toSorted()).toEqual(['AAPL', 'META', 'MSFT', 'NVDA'])
    expect(canceledOrderIds).toHaveLength(4)
    expect(result).toMatchObject({
      _tag: 'PostMutationReconciliation',
      logContext: { mutationAction: 'CANCEL', mutationPhase: 'CLOSE' },
    })
    if ('_tag' in result && result._tag === 'PostMutationReconciliation') {
      // Multi-symbol parallel release omits single-cycle probe ID so full capture reconciles all 4 brackets at once.
      expect(result.protectionReleaseCycleId).toBeUndefined()
      expect(result.protectionExitOrigin).toBeUndefined()
    }
  })

  test('4-symbol multi-cycle XenonPhaseClose (P2_EXIT) dispatches all 4 distinct symbols concurrently in a single pass', async () => {
    const entryAt = '2026-09-04T17:15:02.000Z'
    // P2_EXIT is at 330m after 09:30 ET open = 15:00 ET = 19:00 UTC (+ 1s signal delay).
    const phaseCloseAt = '2026-09-04T19:00:02.000Z'
    const fixtures = await Promise.all(
      symbolsFour.map((symbol, index) =>
        buildSymbolCycleFixture({
          symbol,
          nonce: index + 11,
          entryAt,
          observedAt: phaseCloseAt,
          xenonTag: 'P2_MID_SEMI',
        }),
      ),
    )
    const recon = makeExactRecon(
      phaseCloseAt,
      fixtures.map((fx) => fx.position),
      fixtures.flatMap((fx) => [fx.parentOrder, fx.profitOrder, fx.stopOrder]),
    )
    const byCycleId = new Map(fixtures.map((fx) => [fx.cycle.identity.cycleId, fx]))
    const byIntentId = new Map(fixtures.map((fx) => [fx.entryIntent.intentId, fx]))

    const allFourInFlight = Deferred.makeUnsafe<void>()
    let inFlight = 0
    let maxConcurrentInFlight = 0
    const canceled: { readonly symbol: string; readonly reason: JevExitReason | undefined }[] = []

    const services = makeExactReconciliationServices(Authority.Execution)
    const cycleStore: CycleStoreShape = cycleStoreFixture({
      readDecisionDocument: (id) => {
        const fx = byCycleId.get(id)
        return Effect.succeed(fx === undefined ? Option.none() : Option.some(fx.document))
      },
      readUnfinished: () => Effect.succeed(fixtures.map((fx) => fx.cycle)),
      readOldestUnfinished: () => Effect.succeed(Option.some(fixtures[0]!.cycle)),
    })
    const broker: BrokerReadShape = {
      ...services.brokerRead,
      marketCalendar: () =>
        Effect.succeed({
          value: calendar,
          evidence: { requestId: 'cal', status: 200, contentHash: 'f'.repeat(64), observedAt: phaseCloseAt },
        }),
    }
    const context: CycleRunContext = {
      cycleBindingId: baseDraft.identity.qualificationRunId,
      accountId,
      strategyName: 'jev',
      strategyProtocolHash: baseDraft.identity.strategyProtocolHash,
      executionPolicy,
      nextEntryWindowReadiness: () => Effect.succeed(Option.none()),
      buildDecision: unexpected,
      buildDecisionEvidence: unexpected,
    }

    const result = await Effect.runPromise(
      TestClock.setTime(Date.parse(phaseCloseAt)).pipe(
        Effect.andThen(
          runRecoveryFirstCyclePass(
            {
              accountId,
              authorityGenerationHash: generationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy: v61Strategy,
              intradayMarketData: makeQuoteMarketData(phaseCloseAt),
            },
            basePolicy,
            context,
            { read: Effect.succeed(recon), refresh: Effect.succeed(recon) },
            {
              _tag: 'Mutation',
              executionProgram: {
                cancelProtectionOrder: (
                  intentId: string,
                  brokerOrderId: string,
                  exitTarget: JevExitTarget | undefined,
                ) =>
                  Effect.gen(function* () {
                    const fx = byIntentId.get(intentId)!
                    inFlight += 1
                    maxConcurrentInFlight = Math.max(maxConcurrentInFlight, inFlight)
                    canceled.push({ symbol: fx.symbol, reason: exitTarget?.reason })
                    if (inFlight === symbolsFour.length) {
                      yield* Deferred.succeed(allFourInFlight, undefined)
                    }
                    yield* Deferred.await(allFourInFlight)
                    inFlight -= 1
                    return makeFreshCancelReceipt(intentId, brokerOrderId, phaseCloseAt)
                  }),
              } as never,
            },
            recon,
            { cycles: fixtures.map((fx) => fx.cycle) },
          ),
        ),
        Effect.provideService(BrokerRead, broker),
        Effect.provideService(CycleStore, cycleStore),
        Effect.provideService(CandidateObservationStore, {
          record: () => unexpected(),
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
        }),
        withExecutionStores(services.executionStore),
        withFixtureIntentStore({
          read: (id) => Effect.succeed(Option.fromUndefinedOr(byIntentId.get(id)?.storedIntent)),
          protectionForCycle: (cycleId) => {
            const fx = byCycleId.get(cycleId)
            return Effect.succeed(fx === undefined ? [] : [fx.storedIntent])
          },
        }),
        withFixtureMutationStore({
          latest: (id, op) =>
            Effect.succeed(op === MutationOperation.Submit ? byIntentId.get(id)?.submitEvent : undefined),
        }),
        Effect.provideService(WriterFence, services.writerFence),
        Effect.provideService(JevPositionStore, {
          read: ({ cycleId, brokerState }) => {
            const fx = byCycleId.get(cycleId)!
            const entryMicros = entryPriceBySymbol[fx.symbol]!
            const decoded = Result.getOrThrow(
              decodeJevPortfolio({
                purpose: JevPurpose.Manage,
                concurrentDisjointPositions: true,
                brokerState,
                entryDecisionHash: fx.document.contentHash,
                exitPolicy: fx.exitPolicy,
                protectionIntentIds: [fx.entryIntent.intentId],
                exitRequestedAt: null,
                profitExitRequested: false,
                entryIntentIds: [fx.entryIntent.intentId],
                entryFills: [
                  {
                    schemaVersion: 'bayn.fill.v2',
                    accountId,
                    fillId: `${fx.symbol.toLowerCase()}-fill`,
                    brokerOrderId: fx.parentOrder.brokerOrderId,
                    clientOrderId: fx.entryIntent.clientOrderId,
                    intentId: fx.entryIntent.intentId,
                    symbol: fx.symbol,
                    side: OrderSide.Buy,
                    quantityAtoms: fx.entryIntent.quantityAtoms,
                    priceAtoms: (entryMicros * 1_000n).toString(),
                    feeMicros: '0',
                    occurredAt: entryAt,
                  },
                ],
                entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
                protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
              }),
            )
            if (decoded.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
            return Effect.succeed(decoded)
          },
        }),
        provideJevTestServices,
        Effect.provide(BaynFeatureFlagsStatic({ xenonTripleRisk: true })),
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(maxConcurrentInFlight).toBe(4)
    expect(canceled.map((item) => item.symbol).toSorted()).toEqual(['AAPL', 'META', 'MSFT', 'NVDA'])
    expect(canceled.every((item) => item.reason === JevExitReason.XenonPhaseClose)).toBe(true)
    expect(result).toMatchObject({ _tag: 'PostMutationReconciliation' })
  })

  test('4-symbol single-cycle basket EOD flatten dispatches all 4 distinct symbols concurrently in advancePositionProtection', async () => {
    const entryAt = '2026-09-04T15:00:02.000Z'
    const eodAt = '2026-09-04T19:56:00.000Z'
    const legs = await Promise.all(
      symbolsFour.map((symbol, index) =>
        buildSymbolCycleFixture({ symbol, nonce: index + 21, entryAt, observedAt: eodAt }),
      ),
    )
    const primary = legs[0]!
    const combinedPlans = Object.fromEntries(legs.map((leg) => [leg.symbol, makePlan(leg.symbol, 10, entryAt)]))
    const combinedDocument = {
      ...primary.document,
      orderedIntentIds: legs.map((leg) => leg.entryIntent.intentId),
      strategyDecision: {
        schemaVersion: 'bayn.jev-entry-target.v7',
        exitPolicy: jevPositionExitPolicy(v61, combinedPlans),
        evidence: { observation: { protocol: v61 } },
      },
    } as unknown as ExecutionDecisionDocument
    const recon = makeExactRecon(
      eodAt,
      legs.map((leg) => leg.position),
      legs.flatMap((leg) => [leg.parentOrder, leg.profitOrder, leg.stopOrder]),
    )
    const byIntentId = new Map(legs.map((leg) => [leg.entryIntent.intentId, leg]))

    const allFourInFlight = Deferred.makeUnsafe<void>()
    let inFlight = 0
    let maxConcurrentInFlight = 0
    const canceledSymbols: string[] = []

    const result = await Effect.runPromise(
      TestClock.setTime(Date.parse(eodAt)).pipe(
        Effect.andThen(
          advancePositionProtection({
            input: {
              accountId,
              authorityGenerationHash: generationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy: v61Strategy,
              intradayMarketData: makeQuoteMarketData(eodAt),
            },
            cycle: primary.cycle,
            document: combinedDocument,
            protocol: v61,
            policy: basePolicy,
            reconciliation: recon,
            capability: {
              _tag: 'Mutation',
              executionProgram: {
                cancelProtectionOrder: (intentId: string, brokerOrderId: string) =>
                  Effect.gen(function* () {
                    const leg = byIntentId.get(intentId)!
                    inFlight += 1
                    maxConcurrentInFlight = Math.max(maxConcurrentInFlight, inFlight)
                    canceledSymbols.push(leg.symbol)
                    if (inFlight === symbolsFour.length) {
                      yield* Deferred.succeed(allFourInFlight, undefined)
                    }
                    yield* Deferred.await(allFourInFlight)
                    inFlight -= 1
                    return makeFreshCancelReceipt(intentId, brokerOrderId, eodAt)
                  }),
              } as never,
            },
            closeDue: true,
            closeExpiresAt: '2026-09-04T20:00:00.000Z',
          }),
        ),
        withFixtureIntentStore({
          read: (id) => Effect.succeed(Option.fromUndefinedOr(byIntentId.get(id)?.storedIntent)),
          protectionForCycle: () => Effect.succeed(legs.map((leg) => leg.storedIntent)),
        }),
        withFixtureMutationStore({
          latest: (id, op) =>
            Effect.succeed(op === MutationOperation.Submit ? byIntentId.get(id)?.submitEvent : undefined),
        }),
        Effect.provideService(JevPositionStore, { read: unexpected }),
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(MAX_CONCURRENT_PROTECTION_RELEASES).toBeGreaterThanOrEqual(4)
    expect(maxConcurrentInFlight).toBe(4)
    expect(canceledSymbols.toSorted()).toEqual(['AAPL', 'META', 'MSFT', 'NVDA'])
    expect(result).toMatchObject({ _tag: 'PostMutationReconciliation' })
    if (result._tag === 'PostMutationReconciliation') {
      expect(result.protectionReleaseCycleId).toBeUndefined()
    }
  })

  test('duplicate concurrent release attempts on the SAME symbol stay strictly single-flight serialized while distinct symbols run concurrently', async () => {
    const entryAt = '2026-09-04T15:00:02.000Z'
    const eodAt = '2026-09-04T19:56:00.000Z'
    const nvda1 = await buildSymbolCycleFixture({ symbol: 'NVDA', nonce: 31, entryAt, observedAt: eodAt })
    const nvdaDuplicate = await buildSymbolCycleFixture({ symbol: 'NVDA', nonce: 32, entryAt, observedAt: eodAt })
    const msft = await buildSymbolCycleFixture({ symbol: 'MSFT', nonce: 33, entryAt, observedAt: eodAt })
    const fixtures = [nvda1, nvdaDuplicate, msft]

    const collectorBundle = makeProtectionCancelBatchCollector()
    expect(
      collectorBundle.collector.enqueue({
        cycle: nvda1.cycle,
        symbol: 'NVDA',
        observedAt: eodAt,
        dispatch: Effect.succeed({
          _tag: 'Step',
          step: { _tag: 'Wait', observedAt: eodAt, waitReason: 'PROTECTION_CANCEL_PENDING' },
        }),
      }),
    ).toBe(true)
    expect(
      collectorBundle.collector.enqueue({
        cycle: nvdaDuplicate.cycle,
        symbol: 'NVDA',
        observedAt: eodAt,
        dispatch: Effect.succeed({
          _tag: 'Step',
          step: { _tag: 'Wait', observedAt: eodAt, waitReason: 'PROTECTION_CANCEL_PENDING' },
        }),
      }),
    ).toBe(false)
    expect(collectorBundle.entries().map((entry) => entry.symbol)).toEqual(['NVDA'])

    const recon = makeExactRecon(
      eodAt,
      [nvda1.position, msft.position],
      fixtures.flatMap((fx) => [fx.parentOrder, fx.profitOrder, fx.stopOrder]),
    )
    const byCycleId = new Map(fixtures.map((fx) => [fx.cycle.identity.cycleId, fx]))
    const byIntentId = new Map(fixtures.map((fx) => [fx.entryIntent.intentId, fx]))
    const bothDistinctInFlight = Deferred.makeUnsafe<void>()
    let inFlight = 0
    let maxConcurrentInFlight = 0
    const canceledIntentIds: string[] = []
    const canceledSymbols: string[] = []

    const services = makeExactReconciliationServices(Authority.Execution)
    const cycleStore: CycleStoreShape = cycleStoreFixture({
      readDecisionDocument: (id) => {
        const fx = byCycleId.get(id)
        return Effect.succeed(fx === undefined ? Option.none() : Option.some(fx.document))
      },
      readUnfinished: () => Effect.succeed(fixtures.map((fx) => fx.cycle)),
      readOldestUnfinished: () => Effect.succeed(Option.some(fixtures[0]!.cycle)),
    })
    const broker: BrokerReadShape = {
      ...services.brokerRead,
      marketCalendar: () =>
        Effect.succeed({
          value: calendar,
          evidence: { requestId: 'cal', status: 200, contentHash: 'f'.repeat(64), observedAt: eodAt },
        }),
    }
    const context: CycleRunContext = {
      cycleBindingId: baseDraft.identity.qualificationRunId,
      accountId,
      strategyName: 'jev',
      strategyProtocolHash: baseDraft.identity.strategyProtocolHash,
      executionPolicy,
      nextEntryWindowReadiness: () => Effect.succeed(Option.none()),
      buildDecision: unexpected,
      buildDecisionEvidence: unexpected,
    }

    const result = await Effect.runPromise(
      TestClock.setTime(Date.parse(eodAt)).pipe(
        Effect.andThen(
          runRecoveryFirstCyclePass(
            {
              accountId,
              authorityGenerationHash: generationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy: v61Strategy,
              intradayMarketData: makeQuoteMarketData(eodAt),
            },
            basePolicy,
            context,
            { read: Effect.succeed(recon), refresh: Effect.succeed(recon) },
            {
              _tag: 'Mutation',
              executionProgram: {
                cancelProtectionOrder: (intentId: string, brokerOrderId: string) =>
                  Effect.gen(function* () {
                    const fx = byIntentId.get(intentId)!
                    inFlight += 1
                    maxConcurrentInFlight = Math.max(maxConcurrentInFlight, inFlight)
                    canceledIntentIds.push(intentId)
                    canceledSymbols.push(fx.symbol)
                    if (inFlight === 2) {
                      yield* Deferred.succeed(bothDistinctInFlight, undefined)
                    }
                    yield* Deferred.await(bothDistinctInFlight)
                    inFlight -= 1
                    return makeFreshCancelReceipt(intentId, brokerOrderId, eodAt)
                  }),
              } as never,
            },
            recon,
            { cycles: fixtures.map((fx) => fx.cycle) },
          ),
        ),
        Effect.provideService(BrokerRead, broker),
        Effect.provideService(CycleStore, cycleStore),
        Effect.provideService(CandidateObservationStore, {
          record: () => unexpected(),
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
        }),
        withExecutionStores(services.executionStore),
        withFixtureIntentStore({
          read: (id) => Effect.succeed(Option.fromUndefinedOr(byIntentId.get(id)?.storedIntent)),
          protectionForCycle: (cycleId) => {
            const fx = byCycleId.get(cycleId)
            return Effect.succeed(fx === undefined ? [] : [fx.storedIntent])
          },
        }),
        withFixtureMutationStore({
          latest: (id, op) =>
            Effect.succeed(op === MutationOperation.Submit ? byIntentId.get(id)?.submitEvent : undefined),
        }),
        Effect.provideService(WriterFence, services.writerFence),
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(maxConcurrentInFlight).toBe(2)
    expect(canceledSymbols.toSorted()).toEqual(['MSFT', 'NVDA'])
    expect(canceledIntentIds).toEqual([nvda1.entryIntent.intentId, msft.entryIntent.intentId])
    expect(canceledIntentIds).not.toContain(nvdaDuplicate.entryIntent.intentId)
    expect(result).toMatchObject({ _tag: 'PostMutationReconciliation' })
  })

  test('a non-BrokerMutationError failure or defect on one symbol does not interrupt mid-flight sibling releases and keeps protectionReleaseCycleId', async () => {
    const entryAt = '2026-09-04T15:00:02.000Z'
    const eodAt = '2026-09-04T19:56:00.000Z'
    const nvda = await buildSymbolCycleFixture({ symbol: 'NVDA', nonce: 41, entryAt, observedAt: eodAt })
    const msft = await buildSymbolCycleFixture({ symbol: 'MSFT', nonce: 42, entryAt, observedAt: eodAt })
    const fixtures = [nvda, msft]
    const recon = makeExactRecon(
      eodAt,
      fixtures.map((fx) => fx.position),
      fixtures.flatMap((fx) => [fx.parentOrder, fx.profitOrder, fx.stopOrder]),
    )
    const byCycleId = new Map(fixtures.map((fx) => [fx.cycle.identity.cycleId, fx]))
    const byIntentId = new Map(fixtures.map((fx) => [fx.entryIntent.intentId, fx]))

    for (const failureMode of ['typed-store-error', 'defect'] as const) {
      const msftInFlight = Deferred.makeUnsafe<void>()
      const releaseMsftAfterNvdaFails = Deferred.makeUnsafe<void>()
      const msftCompleted = Deferred.makeUnsafe<void>()
      let nvdaFailed = false
      let msftFinished = false

      const services = makeExactReconciliationServices(Authority.Execution)
      const cycleStore: CycleStoreShape = cycleStoreFixture({
        readAuthoritySlot: () => Effect.succeed(Option.none()),
        readDecisionDocument: (id) => {
          const fx = byCycleId.get(id)
          return Effect.succeed(fx === undefined ? Option.none() : Option.some(fx.document))
        },
        readUnfinished: () => Effect.succeed(fixtures.map((fx) => fx.cycle)),
        readOldestUnfinished: () => Effect.succeed(Option.some(fixtures[0]!.cycle)),
      })
      const broker: BrokerReadShape = {
        ...services.brokerRead,
        marketCalendar: () =>
          Effect.succeed({
            value: calendar,
            evidence: { requestId: 'cal', status: 200, contentHash: 'f'.repeat(64), observedAt: eodAt },
          }),
      }
      const context: CycleRunContext = {
        cycleBindingId: baseDraft.identity.qualificationRunId,
        accountId,
        strategyName: 'jev',
        strategyProtocolHash: baseDraft.identity.strategyProtocolHash,
        executionPolicy,
        nextEntryWindowReadiness: () =>
          Effect.succeed(
            Option.some({
              reason: DecisionReadinessReason.EntryWindowClosed,
              availableAt: '2026-09-04T20:00:00.000Z',
              message: 'no new entry window during held-position consultation test',
            }),
          ),
        buildDecision: unexpected,
        buildDecisionEvidence: unexpected,
      }

      const result = await Effect.runPromise(
        TestClock.setTime(Date.parse(eodAt)).pipe(
          Effect.andThen(
            runRecoveryFirstCyclePass(
              {
                accountId,
                authorityGenerationHash: generationHash,
                reconciliationIntervalMs: 30_000,
                reconciliationPassTimeoutMs: 30_000,
                strategy: v61Strategy,
                intradayMarketData: makeQuoteMarketData(eodAt),
              },
              basePolicy,
              context,
              { read: Effect.succeed(recon), refresh: Effect.succeed(recon) },
              {
                _tag: 'Mutation',
                executionProgram: {
                  cancelProtectionOrder: (intentId: string, brokerOrderId: string) =>
                    Effect.gen(function* () {
                      const fx = byIntentId.get(intentId)!
                      if (fx.symbol === 'NVDA') {
                        // Wait until MSFT is provably suspended mid-flight before failing NVDA.
                        yield* Deferred.await(msftInFlight)
                        nvdaFailed = true
                        if (failureMode === 'defect') {
                          return yield* Effect.die(new Error('simulated NVDA unexpected defect'))
                        }
                        return yield* new IntentStoreError({
                          operation: 'protection-cancel',
                          failure: 'query',
                          message: 'simulated NVDA Postgres store failure',
                        })
                      }
                      yield* Deferred.succeed(msftInFlight, undefined)
                      yield* Deferred.await(releaseMsftAfterNvdaFails)
                      msftFinished = true
                      yield* Deferred.succeed(msftCompleted, undefined)
                      return makeFreshCancelReceipt(intentId, brokerOrderId, eodAt)
                    }).pipe(
                      Effect.onExit((exit) =>
                        byIntentId.get(intentId)?.symbol === 'NVDA' && Exit.isFailure(exit)
                          ? Deferred.succeed(releaseMsftAfterNvdaFails, undefined).pipe(Effect.asVoid)
                          : Effect.void,
                      ),
                    ),
                } as never,
              },
              recon,
              { cycles: fixtures.map((fx) => fx.cycle) },
            ),
          ),
          Effect.provideService(BrokerRead, broker),
          Effect.provideService(CycleStore, cycleStore),
          Effect.provideService(CandidateObservationStore, {
            record: () => unexpected(),
            latestJevWindowEnd: () => Effect.succeed(Option.none()),
          }),
          withExecutionStores(services.executionStore),
          withFixtureIntentStore({
            read: (id) => Effect.succeed(Option.fromUndefinedOr(byIntentId.get(id)?.storedIntent)),
            protectionForCycle: (cycleId) => {
              const fx = byCycleId.get(cycleId)
              return Effect.succeed(fx === undefined ? [] : [fx.storedIntent])
            },
          }),
          withFixtureMutationStore({
            latest: (id, op) =>
              Effect.succeed(op === MutationOperation.Submit ? byIntentId.get(id)?.submitEvent : undefined),
          }),
          Effect.provideService(WriterFence, services.writerFence),
          provideJevTestServices,
          Effect.provide(TestClock.layer()),
        ),
      )

      expect(nvdaFailed, failureMode).toBe(true)
      expect(msftFinished, failureMode).toBe(true)
      expect(await Effect.runPromise(Deferred.isDone(msftCompleted)), failureMode).toBe(true)
      expect(result, failureMode).toMatchObject({
        _tag: 'PostMutationReconciliation',
        protectionReleaseCycleId: msft.cycle.identity.cycleId,
      })
    }
  })

  test('dispatchProtectionCancelBatch propagates failure when zero fresh releases succeed and prioritizes PROTECTION_PUBLICATION_PENDING waits', async () => {
    const entryAt = '2026-09-04T15:00:02.000Z'
    const eodAt = '2026-09-04T19:56:00.000Z'
    const nvda = await buildSymbolCycleFixture({ symbol: 'NVDA', nonce: 51, entryAt, observedAt: eodAt })
    const msft = await buildSymbolCycleFixture({ symbol: 'MSFT', nonce: 52, entryAt, observedAt: eodAt })

    // 1. freshReleases.length === 0 && failures.length > 0 -> waits for sibling, then returns first CycleRunnerError.
    const msftStarted = Deferred.makeUnsafe<void>()
    const releaseMsft = Deferred.makeUnsafe<void>()
    let msftSettled = false
    const expectedError = new CycleRunnerError({
      operation: 'recover-cycle',
      failure: 'operational',
      message: 'simulated NVDA dispatch error',
    })
    const failureExit = await Effect.runPromise(
      dispatchProtectionCancelBatch([
        {
          cycle: nvda.cycle,
          symbol: 'NVDA',
          observedAt: eodAt,
          dispatch: Deferred.await(msftStarted).pipe(
            Effect.andThen(Effect.fail(expectedError)),
            Effect.onExit(() => Deferred.succeed(releaseMsft, undefined).pipe(Effect.asVoid)),
          ),
        },
        {
          cycle: msft.cycle,
          symbol: 'MSFT',
          observedAt: eodAt,
          dispatch: Deferred.succeed(msftStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseMsft)),
            Effect.map(() => {
              msftSettled = true
              return {
                _tag: 'Step' as const,
                step: { _tag: 'Wait' as const, observedAt: eodAt, waitReason: 'PROTECTION_CANCEL_PENDING' as const },
              }
            }),
          ),
        },
      ]).pipe(Effect.exit),
    )
    expect(msftSettled).toBe(true)
    expect(Exit.isFailure(failureExit)).toBe(true)
    if (Exit.isFailure(failureExit)) {
      const found = Cause.findError(failureExit.cause)
      expect(Result.isSuccess(found)).toBe(true)
      if (Result.isSuccess(found)) {
        expect(found.success.message).toBe('simulated NVDA dispatch error')
      }
    }

    // 2. PROTECTION_PUBLICATION_PENDING takes precedence over PROTECTION_CANCEL_PENDING regardless of ordering.
    const waitOutcome = await Effect.runPromise(
      dispatchProtectionCancelBatch([
        {
          cycle: nvda.cycle,
          symbol: 'NVDA',
          observedAt: eodAt,
          dispatch: Effect.succeed({
            _tag: 'Step',
            step: { _tag: 'Wait', observedAt: eodAt, waitReason: 'PROTECTION_CANCEL_PENDING' },
          }),
        },
        {
          cycle: msft.cycle,
          symbol: 'MSFT',
          observedAt: eodAt,
          dispatch: Effect.succeed({
            _tag: 'Step',
            step: { _tag: 'Wait', observedAt: eodAt, waitReason: 'PROTECTION_PUBLICATION_PENDING' },
          }),
        },
      ]),
    )
    expect(waitOutcome).toMatchObject({
      _tag: 'Step',
      step: { _tag: 'Wait', waitReason: 'PROTECTION_PUBLICATION_PENDING' },
    })
  })

  test('priority-inversion regression: earlier protection cancel dispatches and blocks later EntrySubmitting SUBMIT and Arm SUBMIT in the same pass', async () => {
    // Subcase A: Cycle 0 (AAPL) needs urgent ProtectiveStop cancel; Cycle 1 (MSFT) is EntrySubmitting ready to SUBMIT.
    {
      const entryAt = '2026-09-04T15:00:02.000Z'
      const checkAt = '2026-09-04T15:10:02.000Z'
      const aapl = await buildSymbolCycleFixture({ symbol: 'AAPL', nonce: 61, entryAt, observedAt: checkAt })
      const msftBase = await buildSymbolCycleFixture({
        symbol: 'MSFT',
        nonce: 62,
        entryAt: checkAt,
        observedAt: checkAt,
      })
      // Make MSFT an unsubmitted APPROVED entry intent ready to SUBMIT.
      const { terminalOutcome: _terminalOutcome, ...msftNonTerminalIntent } = msftBase.entryIntent
      const msftPendingIntent: Intent = {
        ...msftNonTerminalIntent,
        state: IntentState.Approved,
      }
      const msftStoredIntent: StoredIntent = {
        ...msftBase.storedIntent,
        intent: msftPendingIntent,
        stateVersion: 2,
      }
      const aaplStopPrice = Number(BigInt(aapl.exitPolicy.plans['AAPL']!.levels.stopPriceMicros)) / 1_000_000
      // Breach AAPL's protective stop so Cycle 0 queues an urgent ProtectiveStop CancelProtection.
      const stopBreachMarketData: IntradayMarketDataService = {
        check: Effect.void,
        verifyReference: unexpected,
        loadSnapshot: (query) =>
          Effect.sync(() => {
            const raw = makeIntradayMomentumTestSnapshot(v61, { ...query, archiveWatermarks: [] }, { AAPL: 0, MSFT: 0 })
            const quotes = raw.quotes.map((q) =>
              q.symbol === 'AAPL'
                ? {
                    ...q,
                    feed: 'iex' as const,
                    bidPrice: aaplStopPrice - 0.5,
                    askPrice: aaplStopPrice - 0.45,
                    bidSize: 500,
                    askSize: 500,
                    eventAt: checkAt,
                    ingestedAt: checkAt,
                  }
                : q,
            )
            return streamingFixtureFromRaw({ ...raw, quotes }, query).snapshot
          }),
      }
      const recon = makeExactRecon(checkAt, [aapl.position], [aapl.parentOrder, aapl.profitOrder, aapl.stopOrder])
      const fixtures = [aapl, msftBase]
      const byCycleId = new Map(fixtures.map((fx) => [fx.cycle.identity.cycleId, fx]))
      const canceledSymbols: string[] = []
      let submitCalls = 0

      const services = makeExactReconciliationServices(Authority.Execution)
      const cycleStore: CycleStoreShape = cycleStoreFixture({
        readDecisionDocument: (id) => {
          const fx = byCycleId.get(id)
          return Effect.succeed(fx === undefined ? Option.none() : Option.some(fx.document))
        },
        readUnfinished: () => Effect.succeed(fixtures.map((fx) => fx.cycle)),
        readOldestUnfinished: () => Effect.succeed(Option.some(aapl.cycle)),
      })
      const broker: BrokerReadShape = {
        ...services.brokerRead,
        marketCalendar: () =>
          Effect.succeed({
            value: calendar,
            evidence: { requestId: 'cal', status: 200, contentHash: 'f'.repeat(64), observedAt: checkAt },
          }),
      }
      const context: CycleRunContext = {
        cycleBindingId: baseDraft.identity.qualificationRunId,
        accountId,
        strategyName: 'jev',
        strategyProtocolHash: baseDraft.identity.strategyProtocolHash,
        executionPolicy,
        nextEntryWindowReadiness: () =>
          Effect.succeed(
            Option.some({
              reason: DecisionReadinessReason.EntryWindowClosed,
              availableAt: '2026-09-04T20:00:00.000Z',
              message: 'no new entry window during held-position consultation test',
            }),
          ),
        buildDecision: unexpected,
        buildDecisionEvidence: unexpected,
      }

      const result = await Effect.runPromise(
        TestClock.setTime(Date.parse(checkAt)).pipe(
          Effect.andThen(
            runRecoveryFirstCyclePass(
              {
                accountId,
                authorityGenerationHash: generationHash,
                reconciliationIntervalMs: 30_000,
                reconciliationPassTimeoutMs: 30_000,
                strategy: v61Strategy,
                intradayMarketData: stopBreachMarketData,
              },
              basePolicy,
              context,
              { read: Effect.succeed(recon), refresh: Effect.succeed(recon) },
              {
                _tag: 'Mutation',
                executionProgram: {
                  submitIntent: () => {
                    submitCalls += 1
                    return Effect.die(new Error('MSFT entry SUBMIT must not preempt queued AAPL protection cancel'))
                  },
                  cancelProtectionOrder: (intentId: string, brokerOrderId: string) =>
                    Effect.sync(() => {
                      canceledSymbols.push(intentId === aapl.entryIntent.intentId ? 'AAPL' : 'OTHER')
                      return makeFreshCancelReceipt(intentId, brokerOrderId, checkAt)
                    }),
                } as never,
              },
              recon,
              { cycles: [aapl.cycle, msftBase.cycle] },
            ),
          ),
          Effect.provideService(BrokerRead, broker),
          Effect.provideService(CycleStore, cycleStore),
          Effect.provideService(CandidateObservationStore, {
            record: () => unexpected(),
            latestJevWindowEnd: () => Effect.succeed(Option.none()),
          }),
          withExecutionStores(services.executionStore),
          withFixtureIntentStore({
            read: (id) =>
              Effect.succeed(
                id === aapl.entryIntent.intentId
                  ? Option.some(aapl.storedIntent)
                  : id === msftBase.entryIntent.intentId
                    ? Option.some(msftStoredIntent)
                    : Option.none(),
              ),
            protectionForCycle: (cycleId) =>
              Effect.succeed(cycleId === aapl.cycle.identity.cycleId ? [aapl.storedIntent] : [msftStoredIntent]),
          }),
          withFixtureMutationStore({
            latest: (id, op) =>
              Effect.succeed(
                op === MutationOperation.Submit && id === aapl.entryIntent.intentId ? aapl.submitEvent : undefined,
              ),
          }),
          Effect.provideService(WriterFence, services.writerFence),
          Effect.provideService(JevPositionStore, {
            read: ({ cycleId, brokerState }) => {
              const fx = byCycleId.get(cycleId)!
              const entryMicros = entryPriceBySymbol[fx.symbol]!
              const decoded = Result.getOrThrow(
                decodeJevPortfolio({
                  purpose: JevPurpose.Manage,
                  concurrentDisjointPositions: true,
                  brokerState,
                  entryDecisionHash: fx.document.contentHash,
                  exitPolicy: fx.exitPolicy,
                  protectionIntentIds: [fx.entryIntent.intentId],
                  exitRequestedAt: null,
                  profitExitRequested: false,
                  entryIntentIds: [fx.entryIntent.intentId],
                  entryFills: [
                    {
                      schemaVersion: 'bayn.fill.v2',
                      accountId,
                      fillId: `${fx.symbol.toLowerCase()}-fill`,
                      brokerOrderId: fx.parentOrder.brokerOrderId,
                      clientOrderId: fx.entryIntent.clientOrderId,
                      intentId: fx.entryIntent.intentId,
                      symbol: fx.symbol,
                      side: OrderSide.Buy,
                      quantityAtoms: fx.entryIntent.quantityAtoms,
                      priceAtoms: (entryMicros * 1_000n).toString(),
                      feeMicros: '0',
                      occurredAt: entryAt,
                    },
                  ],
                  entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
                  protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
                }),
              )
              if (decoded.purpose !== JevPurpose.Manage) {
                return Effect.die(new Error('Expected Manage portfolio'))
              }
              return Effect.succeed(decoded)
            },
          }),
          provideJevTestServices,
          Effect.provide(TestClock.layer()),
        ),
      )

      expect(submitCalls).toBe(0)
      expect(canceledSymbols).toEqual(['AAPL'])
      expect(result).toMatchObject({
        _tag: 'PostMutationReconciliation',
        protectionReleaseCycleId: aapl.cycle.identity.cycleId,
      })
    }

    // Subcase B: Cycle 0 (AAPL) queues urgent ProtectiveStop cancel; Cycle 1 (META) has an unprotected filled position ready to Arm.
    {
      const entryAt = '2026-09-04T15:00:02.000Z'
      const checkAt = '2026-09-04T15:10:02.000Z'
      const aapl = await buildSymbolCycleFixture({ symbol: 'AAPL', nonce: 63, entryAt, observedAt: checkAt })
      const meta = await buildSymbolCycleFixture({ symbol: 'META', nonce: 64, entryAt, observedAt: checkAt })
      const aaplStopPrice = Number(BigInt(aapl.exitPolicy.plans['AAPL']!.levels.stopPriceMicros)) / 1_000_000
      const stopBreachMarketData: IntradayMarketDataService = {
        check: Effect.void,
        verifyReference: unexpected,
        loadSnapshot: (query) =>
          Effect.sync(() => {
            const raw = makeIntradayMomentumTestSnapshot(v61, { ...query, archiveWatermarks: [] }, { AAPL: 0, META: 0 })
            const quotes = raw.quotes.map((q) =>
              q.symbol === 'AAPL'
                ? {
                    ...q,
                    feed: 'iex' as const,
                    bidPrice: aaplStopPrice - 0.5,
                    askPrice: aaplStopPrice - 0.45,
                    bidSize: 500,
                    askSize: 500,
                    eventAt: checkAt,
                    ingestedAt: checkAt,
                  }
                : q,
            )
            return streamingFixtureFromRaw({ ...raw, quotes }, query).snapshot
          }),
      }
      // META has a filled position & parentOrder but NO open protective orders -> would otherwise Arm!
      const recon = makeExactRecon(
        checkAt,
        [aapl.position, meta.position],
        [aapl.parentOrder, aapl.profitOrder, aapl.stopOrder, meta.parentOrder],
      )
      const fixtures = [aapl, meta]
      const byCycleId = new Map(fixtures.map((fx) => [fx.cycle.identity.cycleId, fx]))
      const byIntentId = new Map(fixtures.map((fx) => [fx.entryIntent.intentId, fx]))
      const canceledSymbols: string[] = []
      let commitClosingCalls = 0
      let submitCalls = 0

      const services = makeExactReconciliationServices(Authority.Execution)
      const cycleStore: CycleStoreShape = cycleStoreFixture({
        readDecisionDocument: (id) => {
          const fx = byCycleId.get(id)
          return Effect.succeed(fx === undefined ? Option.none() : Option.some(fx.document))
        },
        readUnfinished: () => Effect.succeed(fixtures.map((fx) => fx.cycle)),
        readOldestUnfinished: () => Effect.succeed(Option.some(aapl.cycle)),
      })
      const broker: BrokerReadShape = {
        ...services.brokerRead,
        marketCalendar: () =>
          Effect.succeed({
            value: calendar,
            evidence: { requestId: 'cal', status: 200, contentHash: 'f'.repeat(64), observedAt: checkAt },
          }),
      }
      const context: CycleRunContext = {
        cycleBindingId: baseDraft.identity.qualificationRunId,
        accountId,
        strategyName: 'jev',
        strategyProtocolHash: baseDraft.identity.strategyProtocolHash,
        executionPolicy,
        nextEntryWindowReadiness: () =>
          Effect.succeed(
            Option.some({
              reason: DecisionReadinessReason.EntryWindowClosed,
              availableAt: '2026-09-04T20:00:00.000Z',
              message: 'no new entry window during held-position consultation test',
            }),
          ),
        buildDecision: unexpected,
        buildDecisionEvidence: unexpected,
      }

      const result = await Effect.runPromise(
        TestClock.setTime(Date.parse(checkAt)).pipe(
          Effect.andThen(
            runRecoveryFirstCyclePass(
              {
                accountId,
                authorityGenerationHash: generationHash,
                reconciliationIntervalMs: 30_000,
                reconciliationPassTimeoutMs: 30_000,
                strategy: v61Strategy,
                intradayMarketData: stopBreachMarketData,
              },
              basePolicy,
              context,
              { read: Effect.succeed(recon), refresh: Effect.succeed(recon) },
              {
                _tag: 'Mutation',
                executionProgram: {
                  submitIntent: () => {
                    submitCalls += 1
                    return Effect.die(new Error('META Arm SUBMIT must not preempt queued AAPL protection cancel'))
                  },
                  cancelProtectionOrder: (intentId: string, brokerOrderId: string) =>
                    Effect.sync(() => {
                      canceledSymbols.push(byIntentId.get(intentId)!.symbol)
                      return makeFreshCancelReceipt(intentId, brokerOrderId, checkAt)
                    }),
                } as never,
              },
              recon,
              { cycles: [aapl.cycle, meta.cycle] },
            ),
          ),
          Effect.provideService(BrokerRead, broker),
          Effect.provideService(CycleStore, cycleStore),
          Effect.provideService(CandidateObservationStore, {
            record: () => unexpected(),
            latestJevWindowEnd: () => Effect.succeed(Option.none()),
          }),
          withExecutionStores(services.executionStore),
          withFixtureIntentStore({
            read: (id) => Effect.succeed(Option.fromUndefinedOr(byIntentId.get(id)?.storedIntent)),
            protectionForCycle: (cycleId) => {
              const fx = byCycleId.get(cycleId)
              return Effect.succeed(fx === undefined ? [] : [fx.storedIntent])
            },
            commitClosing: () => {
              commitClosingCalls += 1
              return Effect.die(new Error('META Arm commitClosing must not run while AAPL cancel is queued'))
            },
          }),
          withFixtureMutationStore({
            latest: (id, op) =>
              Effect.succeed(op === MutationOperation.Submit ? byIntentId.get(id)?.submitEvent : undefined),
          }),
          Effect.provideService(WriterFence, services.writerFence),
          Effect.provideService(JevPositionStore, {
            read: ({ cycleId, brokerState }) => {
              const fx = byCycleId.get(cycleId)!
              const entryMicros = entryPriceBySymbol[fx.symbol]!
              const decoded = Result.getOrThrow(
                decodeJevPortfolio({
                  purpose: JevPurpose.Manage,
                  concurrentDisjointPositions: true,
                  brokerState,
                  entryDecisionHash: fx.document.contentHash,
                  exitPolicy: fx.exitPolicy,
                  protectionIntentIds: [fx.entryIntent.intentId],
                  exitRequestedAt: null,
                  profitExitRequested: false,
                  entryIntentIds: [fx.entryIntent.intentId],
                  entryFills: [
                    {
                      schemaVersion: 'bayn.fill.v2',
                      accountId,
                      fillId: `${fx.symbol.toLowerCase()}-fill`,
                      brokerOrderId: fx.parentOrder.brokerOrderId,
                      clientOrderId: fx.entryIntent.clientOrderId,
                      intentId: fx.entryIntent.intentId,
                      symbol: fx.symbol,
                      side: OrderSide.Buy,
                      quantityAtoms: fx.entryIntent.quantityAtoms,
                      priceAtoms: (entryMicros * 1_000n).toString(),
                      feeMicros: '0',
                      occurredAt: entryAt,
                    },
                  ],
                  entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
                  protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
                }),
              )
              if (decoded.purpose !== JevPurpose.Manage) {
                return Effect.die(new Error('Expected Manage portfolio'))
              }
              return Effect.succeed(decoded)
            },
          }),
          provideJevTestServices,
          Effect.provide(TestClock.layer()),
        ),
      )

      expect(commitClosingCalls).toBe(0)
      expect(submitCalls).toBe(0)
      expect(canceledSymbols).toEqual(['AAPL'])
      expect(result).toMatchObject({
        _tag: 'PostMutationReconciliation',
        protectionReleaseCycleId: aapl.cycle.identity.cycleId,
      })
    }
  })

  test('later bound cycle recovery failure still flushes earlier and sibling healthy protection cancels and reports the error', async () => {
    const entryAt = '2026-09-04T15:00:02.000Z'
    const eodAt = '2026-09-04T19:56:00.000Z'
    const aapl = await buildSymbolCycleFixture({ symbol: 'AAPL', nonce: 71, entryAt, observedAt: eodAt })
    const brokenMsft = await buildSymbolCycleFixture({ symbol: 'MSFT', nonce: 72, entryAt, observedAt: eodAt })
    const nvda = await buildSymbolCycleFixture({ symbol: 'NVDA', nonce: 73, entryAt, observedAt: eodAt })

    const runFailureFlush = async (options: {
      readonly fixtures: readonly SymbolCycleFixture[]
      readonly freshCancel: boolean
    }) => {
      const healthy = options.fixtures.filter((fx) => fx.symbol !== 'MSFT')
      const recon = makeExactRecon(
        eodAt,
        healthy.map((fx) => fx.position),
        healthy.flatMap((fx) => [fx.parentOrder, fx.profitOrder, fx.stopOrder]),
      )
      const byCycleId = new Map(options.fixtures.map((fx) => [fx.cycle.identity.cycleId, fx]))
      const byIntentId = new Map(options.fixtures.map((fx) => [fx.entryIntent.intentId, fx]))
      const allHealthyInFlight = Deferred.makeUnsafe<void>()
      let inFlight = 0
      let maxConcurrentInFlight = 0
      const canceledSymbols: string[] = []
      const logs: { readonly message: unknown; readonly annotations: Record<string, unknown> }[] = []
      const logger = Logger.map(Logger.formatStructured, ({ message, annotations }) => {
        logs.push({ message, annotations })
      })

      const services = makeExactReconciliationServices(Authority.Execution)
      const cycleStore: CycleStoreShape = cycleStoreFixture({
        readDecisionDocument: (id) => {
          if (id === brokenMsft.cycle.identity.cycleId) {
            return Effect.fail(
              new CycleStoreError({
                operation: 'read-decision-document',
                failure: 'query',
                message: 'simulated corrupted MSFT decision document read failure',
              }),
            )
          }
          const fx = byCycleId.get(id)
          return Effect.succeed(fx === undefined ? Option.none() : Option.some(fx.document))
        },
        readUnfinished: () => Effect.succeed(options.fixtures.map((fx) => fx.cycle)),
        readOldestUnfinished: () => Effect.succeed(Option.some(options.fixtures[0]!.cycle)),
      })
      const broker: BrokerReadShape = {
        ...services.brokerRead,
        marketCalendar: () =>
          Effect.succeed({
            value: calendar,
            evidence: { requestId: 'cal', status: 200, contentHash: 'f'.repeat(64), observedAt: eodAt },
          }),
      }
      const context: CycleRunContext = {
        cycleBindingId: baseDraft.identity.qualificationRunId,
        accountId,
        strategyName: 'jev',
        strategyProtocolHash: baseDraft.identity.strategyProtocolHash,
        executionPolicy,
        nextEntryWindowReadiness: () => Effect.succeed(Option.none()),
        buildDecision: unexpected,
        buildDecisionEvidence: unexpected,
      }

      const exit = await Effect.runPromise(
        TestClock.setTime(Date.parse(eodAt)).pipe(
          Effect.andThen(
            runRecoveryFirstCyclePass(
              {
                accountId,
                authorityGenerationHash: generationHash,
                reconciliationIntervalMs: 30_000,
                reconciliationPassTimeoutMs: 30_000,
                strategy: v61Strategy,
                intradayMarketData: makeQuoteMarketData(eodAt),
              },
              basePolicy,
              context,
              { read: Effect.succeed(recon), refresh: Effect.succeed(recon) },
              {
                _tag: 'Mutation',
                executionProgram: {
                  cancelProtectionOrder: (intentId: string, brokerOrderId: string) =>
                    Effect.gen(function* () {
                      const fx = byIntentId.get(intentId)!
                      inFlight += 1
                      maxConcurrentInFlight = Math.max(maxConcurrentInFlight, inFlight)
                      canceledSymbols.push(fx.symbol)
                      if (inFlight === healthy.length) {
                        yield* Deferred.succeed(allHealthyInFlight, undefined)
                      }
                      yield* Deferred.await(allHealthyInFlight)
                      inFlight -= 1
                      if (!options.freshCancel) {
                        return { _tag: 'PendingUnknown' as const }
                      }
                      return makeFreshCancelReceipt(intentId, brokerOrderId, eodAt)
                    }),
                } as never,
              },
              recon,
              { cycles: options.fixtures.map((fx) => fx.cycle) },
            ),
          ),
          Effect.provideService(BrokerRead, broker),
          Effect.provideService(CycleStore, cycleStore),
          Effect.provideService(CandidateObservationStore, {
            record: () => unexpected(),
            latestJevWindowEnd: () => Effect.succeed(Option.none()),
          }),
          withExecutionStores(services.executionStore),
          withFixtureIntentStore({
            read: (id) => Effect.succeed(Option.fromUndefinedOr(byIntentId.get(id)?.storedIntent)),
            protectionForCycle: (cycleId) => {
              const fx = byCycleId.get(cycleId)
              return Effect.succeed(fx === undefined ? [] : [fx.storedIntent])
            },
          }),
          withFixtureMutationStore({
            latest: (id, op) =>
              Effect.succeed(op === MutationOperation.Submit ? byIntentId.get(id)?.submitEvent : undefined),
          }),
          Effect.provideService(WriterFence, services.writerFence),
          provideJevTestServices,
          Effect.provide(Logger.layer([logger])),
          Effect.provide(TestClock.layer()),
          Effect.exit,
        ),
      )

      return { exit, maxConcurrentInFlight, canceledSymbols, logs }
    }

    // 1. Multi-symbol fresh flush across [AAPL, broken MSFT, NVDA]: both AAPL & NVDA flush concurrently, MSFT failure logged, shared PostMutationReconciliation returned.
    const multiFresh = await runFailureFlush({ fixtures: [aapl, brokenMsft, nvda], freshCancel: true })
    expect(multiFresh.maxConcurrentInFlight).toBe(2)
    expect(multiFresh.canceledSymbols.toSorted()).toEqual(['AAPL', 'NVDA'])
    expect(Exit.isSuccess(multiFresh.exit)).toBe(true)
    if (Exit.isSuccess(multiFresh.exit)) {
      expect(multiFresh.exit.value).toMatchObject({ _tag: 'PostMutationReconciliation' })
      if ('_tag' in multiFresh.exit.value && multiFresh.exit.value._tag === 'PostMutationReconciliation') {
        expect(multiFresh.exit.value.protectionReleaseCycleId).toBeUndefined()
      }
    }
    expect(
      multiFresh.logs.some(
        (entry) =>
          entry.annotations['cycleId'] === brokenMsft.cycle.identity.cycleId &&
          entry.annotations['failure'] === 'store',
      ),
    ).toBe(true)

    // 2. Single fresh flush across [AAPL, broken MSFT]: AAPL flushes once, keeps protectionReleaseCycleId, and logs MSFT failure.
    const singleFresh = await runFailureFlush({ fixtures: [aapl, brokenMsft], freshCancel: true })
    expect(singleFresh.canceledSymbols).toEqual(['AAPL'])
    expect(Exit.isSuccess(singleFresh.exit)).toBe(true)
    if (Exit.isSuccess(singleFresh.exit)) {
      expect(singleFresh.exit.value).toMatchObject({
        _tag: 'PostMutationReconciliation',
        protectionReleaseCycleId: aapl.cycle.identity.cycleId,
      })
    }
    expect(
      singleFresh.logs.some(
        (entry) =>
          entry.annotations['cycleId'] === brokenMsft.cycle.identity.cycleId &&
          entry.annotations['failure'] === 'store',
      ),
    ).toBe(true)

    // 3. When queued release produces Wait (no fresh broker cancel), AAPL still attempted and broken MSFT's CycleRunnerError surfaces directly.
    const waitOnly = await runFailureFlush({ fixtures: [aapl, brokenMsft], freshCancel: false })
    expect(waitOnly.canceledSymbols).toEqual(['AAPL'])
    expect(Exit.isFailure(waitOnly.exit)).toBe(true)
    if (Exit.isFailure(waitOnly.exit)) {
      const found = Cause.findError(waitOnly.exit.cause)
      expect(Result.isSuccess(found)).toBe(true)
      if (Result.isSuccess(found)) {
        expect(found.success).toBeInstanceOf(CycleRunnerError)
      }
    }
  })

  test('pass-level optional JevExitAdvice budget caps 4 concurrent held v61 cycles under 12s while giving a single cycle the full 5.5s budget', async () => {
    const entryAt = '2026-09-04T17:15:02.000Z'
    const checkAt = '2026-09-04T17:31:02.000Z'

    const makeHoldAdviceResponse = (
      request: ReturnType<typeof prepareJevRequest> extends Result.Result<infer T, unknown>
        ? T extends { readonly request: infer R }
          ? R
          : never
        : never,
    ) => {
      const regime = {
        favorable_continuation: 0.6,
        orderly_pullback: 0.25,
        stalled_drift: 0.1,
        adverse_reversal: 0.05,
      }
      const probs = { '0': 0.05, '1': 0.1, '2': 0.25, '3': 0.4, '4': 0.2 }
      const score = Object.entries(probs).reduce((acc, [k, v]) => acc + Number(k) * v, 0)
      const q = JEV_EXIT_ADVICE_QUESTION_NAMES
      const partQuestion = request.questions[q.participationQuality]
      const legend =
        partQuestion?.type === 'score'
          ? Object.fromEntries(partQuestion.criteria.map((description, index) => [String(index), description]))
          : {}
      return {
        model: jevModel,
        answers: {
          [q.evidenceIdentifiable]: { type: 'noul' as const, noul: 0.9 },
          [q.trajectoryRegime]: {
            type: 'choice' as const,
            choice: 'favorable_continuation',
            confidence: 0.85,
            probabilities: regime,
          },
          [q.thesisIntact]: { type: 'noul' as const, noul: 0.85 },
          [q.adverseReversalConfirmed]: { type: 'noul' as const, noul: 0.1 },
          [q.continuationLikely]: { type: 'noul' as const, noul: 0.8 },
          [q.participationQuality]: { type: 'score' as const, score, confidence: 0.9, probabilities: probs, legend },
          [q.winnerExhaustion]: { type: 'noul' as const, noul: 0.15 },
        },
        usage: { input_tokens: 410, output_tokens: 28 },
      }
    }

    const makeConsultationMarketData = (symbols: readonly string[]): IntradayMarketDataService => ({
      check: Effect.void,
      verifyReference: unexpected,
      loadSnapshot: (query) =>
        Effect.sync(() => {
          const raw = makeIntradayMomentumTestSnapshot(
            v61,
            { ...query, archiveWatermarks: [] },
            Object.fromEntries(symbols.map((symbol) => [symbol, 0])),
          )
          const startMs = Math.floor(Date.parse(entryAt) / 60_000) * 60_000
          const bars = raw.bars.map((bar) => {
            const entryMicros = entryPriceBySymbol[bar.symbol]
            if (entryMicros === undefined) return bar
            const minuteOffset = Math.floor((Date.parse(bar.eventAt) - startMs) / 60_000)
            if (minuteOffset < 0 || minuteOffset > 16) return bar
            const base = Number(entryMicros) / 1_000_000
            const close = base * (1 - minuteOffset * 0.0003)
            const open = minuteOffset === 0 ? base : base * (1 - (minuteOffset - 1) * 0.0003)
            return {
              ...bar,
              open,
              high: Math.max(open, close) + 0.01,
              low: Math.min(open, close) - 0.01,
              close,
              volume: 1000,
              vwap: close,
            }
          })
          const quotes = raw.quotes.map((q) => {
            const entryMicros = entryPriceBySymbol[q.symbol]
            if (entryMicros === undefined) return q
            const mark = (Number(entryMicros) / 1_000_000) * (1 - 15 * 0.0003)
            return {
              ...q,
              feed: 'iex' as const,
              bidPrice: mark - 0.01,
              askPrice: mark + 0.01,
              bidSize: 500,
              askSize: 500,
              eventAt: query.observedAt,
              ingestedAt: query.observedAt,
            }
          })
          return streamingFixtureFromRaw({ ...raw, bars, quotes }, query).snapshot
        }),
    })

    const runConsultationScenario = async (
      scenarioSymbols: readonly string[],
      latencyMs: number,
      stopBreachSymbol?: string,
    ) => {
      const fixtures = await Promise.all(
        scenarioSymbols.map((symbol, index) =>
          buildSymbolCycleFixture({
            symbol,
            nonce: 80 + scenarioSymbols.length * 10 + index + (stopBreachSymbol === undefined ? 0 : 100),
            entryAt,
            observedAt: checkAt,
            xenonTag: 'P2_MID_SEMI',
          }),
        ),
      )
      const makeLiveRecon = (at: string) =>
        makeExactRecon(
          at,
          fixtures.map((fx) => ({ ...fx.position, observedAt: at })),
          fixtures.flatMap((fx) =>
            [fx.parentOrder, fx.profitOrder, fx.stopOrder].map((o) => ({ ...o, observedAt: at })),
          ),
        )
      const recon = makeLiveRecon(checkAt)
      const readLiveRecon = Effect.clockWith((clock) =>
        clock.currentTimeMillis.pipe(Effect.map((nowMs) => makeLiveRecon(new Date(nowMs).toISOString()))),
      )
      const byCycleId = new Map(fixtures.map((fx) => [fx.cycle.identity.cycleId, fx]))
      const byIntentId = new Map(fixtures.map((fx) => [fx.entryIntent.intentId, fx]))
      const claimedSlots = new Set<string>()
      const recorded: JevExitAdviceStoreRecordOutcomeInput[] = []
      const canceledSymbols: string[] = []
      const baseMarketData = makeConsultationMarketData(scenarioSymbols)
      const marketData: IntradayMarketDataService =
        stopBreachSymbol === undefined
          ? baseMarketData
          : {
              check: Effect.void,
              verifyReference: unexpected,
              loadSnapshot: (query) =>
                Effect.sync(() => {
                  const raw = makeIntradayMomentumTestSnapshot(
                    v61,
                    { ...query, archiveWatermarks: [] },
                    Object.fromEntries(scenarioSymbols.map((symbol) => [symbol, 0])),
                  )
                  const startMs = Math.floor(Date.parse(entryAt) / 60_000) * 60_000
                  const stopTarget = fixtures.find((fx) => fx.symbol === stopBreachSymbol)!
                  const breachStopPrice =
                    Number(BigInt(stopTarget.exitPolicy.plans[stopBreachSymbol]!.levels.stopPriceMicros)) / 1_000_000
                  const bars = raw.bars.map((bar) => {
                    const entryMicros = entryPriceBySymbol[bar.symbol]
                    if (entryMicros === undefined) return bar
                    const minuteOffset = Math.floor((Date.parse(bar.eventAt) - startMs) / 60_000)
                    if (minuteOffset < 0 || minuteOffset > 16) return bar
                    const base = Number(entryMicros) / 1_000_000
                    const close = base * (1 - minuteOffset * 0.0003)
                    const open = minuteOffset === 0 ? base : base * (1 - (minuteOffset - 1) * 0.0003)
                    return {
                      ...bar,
                      open,
                      high: Math.max(open, close) + 0.01,
                      low: Math.min(open, close) - 0.01,
                      close,
                      volume: 1000,
                      vwap: close,
                    }
                  })
                  const quotes = raw.quotes.map((q) => {
                    const entryMicros = entryPriceBySymbol[q.symbol]
                    if (entryMicros === undefined) return q
                    const mark =
                      q.symbol === stopBreachSymbol
                        ? breachStopPrice - 0.5
                        : (Number(entryMicros) / 1_000_000) * (1 - 15 * 0.0003)
                    return {
                      ...q,
                      feed: 'iex' as const,
                      bidPrice: mark - 0.01,
                      askPrice: mark + 0.01,
                      bidSize: 500,
                      askSize: 500,
                      eventAt: query.observedAt,
                      ingestedAt: query.observedAt,
                    }
                  })
                  return streamingFixtureFromRaw({ ...raw, bars, quotes }, query).snapshot
                }),
            }
      const adviceStore: JevExitAdviceStore['Service'] = {
        readPositionHistory: (): Effect.Effect<JevExitAdvicePositionHistory> =>
          Effect.succeed({ evaluationCount: 0, latestCheckpointMinuteEndAt: null }),
        claimRequest: (req) =>
          Effect.sync(() => {
            const key = `${req.request.cycleId}:${req.request.symbol}:${req.checkpointMinuteEndAt}`
            if (claimedSlots.has(key)) return 'DUPLICATE' as const
            claimedSlots.add(key)
            return 'CLAIMED' as const
          }),
        recordOutcome: (entry) =>
          Effect.sync(() => {
            recorded.push(entry)
          }),
      }
      let evaluateCalls = 0
      const jevClient: JevClient['Service'] = {
        evaluate: (rawRequest) =>
          Effect.gen(function* () {
            evaluateCalls += 1
            const startedMs = yield* Effect.clockWith((clock) => clock.currentTimeMillis)
            // Advance TestClock in small increments so Effect.timeoutOption triggers at exact remaining budget.
            for (let elapsed = 0; elapsed < latencyMs; elapsed += 100) {
              const step = Math.min(100, latencyMs - elapsed)
              yield* TestClock.adjust(step)
              yield* Effect.yieldNow
            }
            const completedMs = yield* Effect.clockWith((clock) => clock.currentTimeMillis)
            const { request, requestHash } = Result.getOrThrow(prepareJevRequest(rawRequest))
            const decoded = Result.getOrThrow(decodeJevResponse(request, makeHoldAdviceResponse(request)))
            const responseHash = Result.getOrThrow(canonicalHashV1Result(decoded))
            return {
              requestHash,
              responseHash,
              startedAt: new Date(startedMs).toISOString(),
              completedAt: new Date(completedMs).toISOString(),
              response: authenticateJevResponse(requestHash, responseHash, decoded),
            }
          }),
      }

      const services = makeExactReconciliationServices(Authority.Execution)
      const cycleStore: CycleStoreShape = cycleStoreFixture({
        readAuthoritySlot: () => Effect.succeed(Option.none()),
        readDecisionDocument: (id) => {
          const fx = byCycleId.get(id)
          return Effect.succeed(fx === undefined ? Option.none() : Option.some(fx.document))
        },
        readUnfinished: () => Effect.succeed(fixtures.map((fx) => fx.cycle)),
        readOldestUnfinished: () => Effect.succeed(Option.some(fixtures[0]!.cycle)),
      })
      const broker: BrokerReadShape = {
        ...services.brokerRead,
        marketCalendar: () =>
          Effect.succeed({
            value: calendar,
            evidence: { requestId: 'cal', status: 200, contentHash: 'f'.repeat(64), observedAt: checkAt },
          }),
      }
      const context: CycleRunContext = {
        cycleBindingId: baseDraft.identity.qualificationRunId,
        accountId,
        strategyName: 'jev',
        strategyProtocolHash: baseDraft.identity.strategyProtocolHash,
        executionPolicy,
        nextEntryWindowReadiness: () =>
          Effect.succeed(
            Option.some({
              reason: DecisionReadinessReason.EntryWindowClosed,
              availableAt: '2026-09-04T20:00:00.000Z',
              message: 'no new entry window during held-position consultation test',
            }),
          ),
        buildDecision: unexpected,
        buildDecisionEvidence: unexpected,
      }

      const startMs = Date.parse(checkAt)
      const { result, endMs } = await Effect.runPromise(
        TestClock.setTime(startMs).pipe(
          Effect.andThen(
            runRecoveryFirstCyclePass(
              {
                accountId,
                authorityGenerationHash: generationHash,
                brokerEnvironment: BrokerEnvironment.Sandbox,
                reconciliationIntervalMs: 30_000,
                reconciliationPassTimeoutMs: 30_000,
                strategy: v61Strategy,
                intradayMarketData: marketData,
              },
              basePolicy,
              context,
              { read: readLiveRecon, refresh: readLiveRecon },
              {
                _tag: 'Mutation',
                executionProgram: {
                  cancelProtectionOrder: (intentId: string, brokerOrderId: string) =>
                    Effect.sync(() => {
                      canceledSymbols.push(byIntentId.get(intentId)!.symbol)
                      return makeFreshCancelReceipt(intentId, brokerOrderId, checkAt)
                    }),
                } as never,
              },
              recon,
              { cycles: fixtures.map((fx) => fx.cycle) },
            ),
          ),
          Effect.flatMap((passResult) =>
            Effect.clockWith((clock) => clock.currentTimeMillis).pipe(
              Effect.map((nowMs) => ({ result: passResult, endMs: nowMs })),
            ),
          ),
          Effect.provideService(BrokerRead, broker),
          Effect.provideService(CycleStore, cycleStore),
          Effect.provideService(CandidateObservationStore, {
            record: () => unexpected(),
            latestJevWindowEnd: () => Effect.succeed(Option.none()),
          }),
          withExecutionStores(services.executionStore),
          withFixtureIntentStore({
            read: (id) => Effect.succeed(Option.fromUndefinedOr(byIntentId.get(id)?.storedIntent)),
            protectionForCycle: (cycleId) => {
              const fx = byCycleId.get(cycleId)
              return Effect.succeed(fx === undefined ? [] : [fx.storedIntent])
            },
          }),
          withFixtureMutationStore({
            latest: (id, op) =>
              Effect.succeed(op === MutationOperation.Submit ? byIntentId.get(id)?.submitEvent : undefined),
          }),
          Effect.provideService(WriterFence, services.writerFence),
          Effect.provideService(JevPositionStore, {
            read: ({ cycleId, brokerState }) => {
              const fx = byCycleId.get(cycleId)!
              const entryMicros = entryPriceBySymbol[fx.symbol]!
              const decoded = Result.getOrThrow(
                decodeJevPortfolio({
                  purpose: JevPurpose.Manage,
                  concurrentDisjointPositions: true,
                  brokerState,
                  entryDecisionHash: fx.document.contentHash,
                  exitPolicy: fx.exitPolicy,
                  protectionIntentIds: [fx.entryIntent.intentId],
                  exitRequestedAt: null,
                  profitExitRequested: false,
                  entryIntentIds: [fx.entryIntent.intentId],
                  entryFills: [
                    {
                      schemaVersion: 'bayn.fill.v2',
                      accountId,
                      fillId: `${fx.symbol.toLowerCase()}-fill`,
                      brokerOrderId: fx.parentOrder.brokerOrderId,
                      clientOrderId: fx.entryIntent.clientOrderId,
                      intentId: fx.entryIntent.intentId,
                      symbol: fx.symbol,
                      side: OrderSide.Buy,
                      quantityAtoms: fx.entryIntent.quantityAtoms,
                      priceAtoms: (entryMicros * 1_000n).toString(),
                      feeMicros: '0',
                      occurredAt: entryAt,
                    },
                  ],
                  entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
                  protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
                }),
              )
              if (decoded.purpose !== JevPurpose.Manage) {
                return Effect.die(new Error('Expected Manage portfolio'))
              }
              return Effect.succeed(decoded)
            },
          }),
          Effect.provideService(JevClient, jevClient),
          Effect.provideService(JevExitAdviceStore, adviceStore),
          provideJevTestServices,
          Effect.provide(BaynFeatureFlagsStatic({ xenonTripleRisk: true })),
          Effect.provide(TestClock.layer()),
        ),
      )

      return { result, elapsedMs: endMs - startMs, evaluateCalls, recorded, canceledSymbols }
    }

    // 1. Single held cycle gets the full 5.5s inference budget and receives a 4.7s Jev response cleanly!
    const single = await runConsultationScenario(['NVDA'], 4_700)
    expect(single.evaluateCalls).toBe(1)
    expect(single.recorded).toHaveLength(1)
    expect(single.recorded[0]!.receipt.outcome.status).toBe('RECEIVED')
    expect(single.elapsedMs).toBe(4_700)

    // 2. 4 concurrent held cycles on the same checkpoint minute stay capped at <= MAX_PASS_OPTIONAL_EXIT_CONSULTATION_BUDGET_MS (12s << 30s).
    const four = await runConsultationScenario(symbolsFour, 4_700)
    expect(four.elapsedMs).toBeLessThanOrEqual(MAX_PASS_OPTIONAL_EXIT_CONSULTATION_BUDGET_MS)
    // Cycle 0 (0..4.7s) & Cycle 1 (4.7..9.4s) complete RECEIVED; Cycle 2 hits remaining 2.6s cap at 12.0s; Cycle 3 defers in 0ms!
    expect(four.recorded.filter((entry) => entry.receipt.outcome.status === 'RECEIVED')).toHaveLength(2)
    expect(four.evaluateCalls).toBeLessThan(symbolsFour.length)
    expect(four.result).toMatchObject({ outcome: 'RECOVERED', action: 'WAITING', waitReason: 'JEV_POSITION_HELD' })

    // 3. Even after Cycles 0..2 exhaust the 12s optional consultation cap, Cycle 3's mandatory ProtectiveStop still fires in the same pass!
    const fourWithStop = await runConsultationScenario(symbolsFour, 4_700, 'META')
    expect(fourWithStop.elapsedMs).toBeLessThanOrEqual(MAX_PASS_OPTIONAL_EXIT_CONSULTATION_BUDGET_MS)
    expect(fourWithStop.canceledSymbols).toEqual(['META'])
    expect(fourWithStop.result).toMatchObject({ _tag: 'PostMutationReconciliation' })
  })
})
