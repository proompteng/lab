import { describe, expect, test } from 'bun:test'
import { Deferred, Effect, Logger, Option, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { orderRequestBody } from '../broker/alpaca-mutations/decisions'
import { BrokerMutationError, MutationFailure, MutationOperation } from '../broker/alpaca-mutations/model'
import { BrokerRead, MarketCalendarObservationSchema, type BrokerReadShape } from '../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { BrokerEnvironment } from '../broker/identity'
import { makeRuntimeProvenanceResult } from '../contracts'
import { makeCycleExecutionPolicyFromModel } from '../cycle/construction'
import { AutonomousCycleSchema, CycleState, type AutonomousCycle } from '../cycle/model'
import { makeIntradayCycleDraft } from '../cycle/runner/calendar-decisions'
import type { CycleRunContext } from '../cycle/runner/model'
import { attachCycleDecisionStoreEvidence } from '../cycle/store/decision-contract'
import { CycleStore, type CycleStoreShape } from '../cycle/store/model'
import {
  AccountStatus,
  Authority,
  intentPlanSchemaVersion,
  IntentState,
  KillState,
  MutationOutcome,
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
import { planExecutionIntent, type StoredIntent } from '../execution/intents/domain'
import { legacyRiskDecisionSchemaVersion, legacyRiskStateSchemaVersion } from '../execution/legacy-wire'
import { MutationEventType, type MutationEvent } from '../execution/mutations/model'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { WriterFence } from '../execution/writer-fence'
import { bindCycleExecutionSession } from '../execution-session'
import { BaynFeatureFlagsStatic } from '../feature-flags/service'
import { canonicalHashV1Result } from '../hash'
import { JevExitReason, type JevExitTarget } from '../jev/exit'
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
  makeProtectionCancelBatchCollector,
  MAX_CONCURRENT_PROTECTION_RELEASES,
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

const roundToCent = (priceMicros: bigint): bigint => (priceMicros / 10_000n) * 10_000n

const makePlan = (
  symbol: string,
  shares: number,
  entryAt: string,
  xenonTag?: 'P2_MID_SEMI',
  roundProtectionToCents = false,
): FundedEntryExitPlan => {
  const entryMicros = entryPriceBySymbol[symbol] ?? 100_000_000n
  const rawStopPriceMicros = priceWithBps(entryMicros, -150)
  const rawStopLimitPriceMicros = priceWithBps(rawStopPriceMicros, -20)
  const rawProfitLimitPriceMicros = priceWithBps(entryMicros, v58SafetyTakeProfitBps)
  const stopPriceMicros = roundProtectionToCents ? roundToCent(rawStopPriceMicros) : rawStopPriceMicros
  const stopLimitPriceMicros = roundProtectionToCents ? roundToCent(rawStopLimitPriceMicros) : rawStopLimitPriceMicros
  const profitLimitPriceMicros = roundProtectionToCents
    ? roundToCent(rawProfitLimitPriceMicros)
    : rawProfitLimitPriceMicros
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
  readonly roundProtectionToCents?: boolean
}): Promise<SymbolCycleFixture> => {
  const shares = options.shares ?? 10
  const qtyAtoms = sh(shares)
  const entryMicros = entryPriceBySymbol[options.symbol] ?? 100_000_000n
  const plan = makePlan(options.symbol, shares, options.entryAt, options.xenonTag, options.roundProtectionToCents)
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

  test('a broker error on one symbol does not interrupt sibling releases and a single surviving fresh release keeps protectionReleaseCycleId', async () => {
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

    const msftCompleted = Deferred.makeUnsafe<void>()
    let msftFinished = false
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
                    if (fx.symbol === 'NVDA') {
                      return yield* new BrokerMutationError({
                        operation: MutationOperation.Cancel,
                        failure: MutationFailure.Unknown,
                        outcome: MutationOutcome.Unknown,
                        message: 'simulated NVDA timeout',
                      })
                    }
                    yield* Deferred.succeed(msftCompleted, undefined)
                    msftFinished = true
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

    expect(msftFinished).toBe(true)
    expect(result).toMatchObject({
      _tag: 'PostMutationReconciliation',
      protectionReleaseCycleId: msft.cycle.identity.cycleId,
    })
  })

  test('later bound cycle recovery failure flushes a single earlier queued release once and logs the sibling failure', async () => {
    const entryAt = '2026-09-04T15:00:02.000Z'
    const eodAt = '2026-09-04T19:56:00.000Z'
    const nvda = await buildSymbolCycleFixture({ symbol: 'NVDA', nonce: 51, entryAt, observedAt: eodAt })
    const msft = await buildSymbolCycleFixture({ symbol: 'MSFT', nonce: 52, entryAt, observedAt: eodAt })
    const fixtures = [nvda, msft]
    const recon = makeExactRecon(
      eodAt,
      fixtures.map((fx) => fx.position),
      fixtures.flatMap((fx) => [fx.parentOrder, fx.profitOrder, fx.stopOrder]),
    )
    const byCycleId = new Map(fixtures.map((fx) => [fx.cycle.identity.cycleId, fx]))
    const byIntentId = new Map(fixtures.map((fx) => [fx.entryIntent.intentId, fx]))
    const canceledSymbols: string[] = []
    const logs: { readonly level: string; readonly message: unknown; readonly annotations: Record<string, unknown> }[] =
      []
    const logger = Logger.map(Logger.formatStructured, ({ level, message, annotations }) => {
      logs.push({ level, message, annotations })
    })

    const services = makeExactReconciliationServices(Authority.Execution)
    const cycleStore: CycleStoreShape = cycleStoreFixture({
      readDecisionDocument: (id) => {
        if (id === msft.cycle.identity.cycleId) return Effect.succeed(Option.none())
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
                  Effect.sync(() => {
                    canceledSymbols.push(byIntentId.get(intentId)!.symbol)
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
        Effect.provide(Logger.layer([logger])),
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(canceledSymbols).toEqual(['NVDA'])
    expect(result).toMatchObject({
      _tag: 'PostMutationReconciliation',
      protectionReleaseCycleId: nvda.cycle.identity.cycleId,
      logContext: { mutationAction: 'CANCEL', mutationPhase: 'CLOSE' },
    })
    const siblingWarning = logs.find(
      (entry) => entry.level === 'WARN' && entry.annotations['cycleId'] === msft.cycle.identity.cycleId,
    )
    expect(siblingWarning).toBeDefined()
    expect(siblingWarning?.annotations['failure']).toBe('store')
    expect(String(siblingWarning?.annotations['message'])).toContain('missing its durable shadow plan')
  })

  test('later bound cycle recovery failure flushes multiple earlier queued releases concurrently and omits single-cycle probe ID', async () => {
    const entryAt = '2026-09-04T15:00:02.000Z'
    const eodAt = '2026-09-04T19:56:00.000Z'
    const nvda = await buildSymbolCycleFixture({ symbol: 'NVDA', nonce: 61, entryAt, observedAt: eodAt })
    const aapl = await buildSymbolCycleFixture({ symbol: 'AAPL', nonce: 62, entryAt, observedAt: eodAt })
    const msft = await buildSymbolCycleFixture({ symbol: 'MSFT', nonce: 63, entryAt, observedAt: eodAt })
    const fixtures = [nvda, aapl, msft]
    const recon = makeExactRecon(
      eodAt,
      fixtures.map((fx) => fx.position),
      fixtures.flatMap((fx) => [fx.parentOrder, fx.profitOrder, fx.stopOrder]),
    )
    const byCycleId = new Map(fixtures.map((fx) => [fx.cycle.identity.cycleId, fx]))
    const byIntentId = new Map(fixtures.map((fx) => [fx.entryIntent.intentId, fx]))
    const bothInFlight = Deferred.makeUnsafe<void>()
    let inFlight = 0
    let maxConcurrentInFlight = 0
    const canceledSymbols: string[] = []
    const logs: { readonly level: string; readonly message: unknown; readonly annotations: Record<string, unknown> }[] =
      []
    const logger = Logger.map(Logger.formatStructured, ({ level, message, annotations }) => {
      logs.push({ level, message, annotations })
    })

    const services = makeExactReconciliationServices(Authority.Execution)
    const cycleStore: CycleStoreShape = cycleStoreFixture({
      readDecisionDocument: (id) => {
        if (id === msft.cycle.identity.cycleId) return Effect.succeed(Option.none())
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
                    inFlight += 1
                    maxConcurrentInFlight = Math.max(maxConcurrentInFlight, inFlight)
                    canceledSymbols.push(byIntentId.get(intentId)!.symbol)
                    if (inFlight === 2) {
                      yield* Deferred.succeed(bothInFlight, undefined)
                    }
                    yield* Deferred.await(bothInFlight)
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
        Effect.provide(Logger.layer([logger])),
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(maxConcurrentInFlight).toBe(2)
    expect(canceledSymbols.toSorted()).toEqual(['AAPL', 'NVDA'])
    expect(result).toMatchObject({
      _tag: 'PostMutationReconciliation',
      logContext: { mutationAction: 'CANCEL', mutationPhase: 'CLOSE' },
    })
    if ('_tag' in result && result._tag === 'PostMutationReconciliation') {
      expect(result.protectionReleaseCycleId).toBeUndefined()
      expect(result.protectionExitOrigin).toBeUndefined()
    }
    const siblingWarning = logs.find(
      (entry) => entry.level === 'WARN' && entry.annotations['cycleId'] === msft.cycle.identity.cycleId,
    )
    expect(siblingWarning).toBeDefined()
    expect(siblingWarning?.annotations['failure']).toBe('store')
  })

  test.each([
    ['BrokerMutationError', 'broker-error'],
    ['non-fresh Accepted', 'replayed'],
  ] as const)(
    'later bound cycle recovery failure is never dropped when earlier queued cancel yields wait (%s)',
    async (_label, mode) => {
      const entryAt = '2026-09-04T15:00:02.000Z'
      const eodAt = '2026-09-04T19:56:00.000Z'
      const nvda = await buildSymbolCycleFixture({
        symbol: 'NVDA',
        nonce: mode === 'broker-error' ? 71 : 73,
        entryAt,
        observedAt: eodAt,
      })
      const msft = await buildSymbolCycleFixture({
        symbol: 'MSFT',
        nonce: mode === 'broker-error' ? 72 : 74,
        entryAt,
        observedAt: eodAt,
      })
      const fixtures = [nvda, msft]
      const recon = makeExactRecon(
        eodAt,
        fixtures.map((fx) => fx.position),
        fixtures.flatMap((fx) => [fx.parentOrder, fx.profitOrder, fx.stopOrder]),
      )
      const byCycleId = new Map(fixtures.map((fx) => [fx.cycle.identity.cycleId, fx]))
      const byIntentId = new Map(fixtures.map((fx) => [fx.entryIntent.intentId, fx]))
      const canceledSymbols: string[] = []

      const services = makeExactReconciliationServices(Authority.Execution)
      const cycleStore: CycleStoreShape = cycleStoreFixture({
        readDecisionDocument: (id) => {
          if (id === msft.cycle.identity.cycleId) return Effect.succeed(Option.none())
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

      const outcome = await Effect.runPromise(
        TestClock.setTime(Date.parse(eodAt)).pipe(
          Effect.andThen(
            Effect.result(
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
                        canceledSymbols.push(byIntentId.get(intentId)!.symbol)
                        if (mode === 'broker-error') {
                          return yield* new BrokerMutationError({
                            operation: MutationOperation.Cancel,
                            failure: MutationFailure.Unknown,
                            outcome: MutationOutcome.Unknown,
                            message: 'simulated NVDA timeout',
                          })
                        }
                        return { ...makeFreshCancelReceipt(intentId, brokerOrderId, eodAt), phase: 'Replayed' as const }
                      }),
                  } as never,
                },
                recon,
                { cycles: fixtures.map((fx) => fx.cycle) },
              ),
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

      expect(canceledSymbols).toEqual(['NVDA'])
      expect(Result.isFailure(outcome)).toBe(true)
      if (Result.isFailure(outcome)) {
        expect(outcome.failure.failure).toBe('store')
        expect(outcome.failure.message).toContain('missing its durable shadow plan')
      }
    },
  )

  test.each([
    ['Fresh', 'fresh'],
    ['Replayed', 'replayed'],
  ] as const)(
    'later bound cycle COMPLETED early return flushes earlier queued release (%s)',
    async (_label, cancelPhase) => {
      const entryAt = '2026-09-04T15:00:02.000Z'
      const eodAt = '2026-09-04T19:56:00.000Z'
      const nvda = await buildSymbolCycleFixture({
        symbol: 'NVDA',
        nonce: cancelPhase === 'fresh' ? 81 : 83,
        entryAt,
        observedAt: eodAt,
      })
      const msft = await buildSymbolCycleFixture({
        symbol: 'MSFT',
        nonce: cancelPhase === 'fresh' ? 82 : 84,
        entryAt,
        observedAt: eodAt,
      })
      const fixtures = [nvda, msft]
      const recon = makeExactRecon(eodAt, [nvda.position], [nvda.parentOrder, nvda.profitOrder, nvda.stopOrder])
      const byCycleId = new Map(fixtures.map((fx) => [fx.cycle.identity.cycleId, fx]))
      const byIntentId = new Map(fixtures.map((fx) => [fx.entryIntent.intentId, fx]))
      const canceledSymbols: string[] = []
      const finishedCycleIds: string[] = []

      const services = makeExactReconciliationServices(Authority.Execution)
      const cycleStore: CycleStoreShape = cycleStoreFixture({
        readDecisionDocument: (id) => {
          const fx = byCycleId.get(id)
          return Effect.succeed(fx === undefined ? Option.none() : Option.some(fx.document))
        },
        readUnfinished: () => Effect.succeed(fixtures.map((fx) => fx.cycle)),
        readOldestUnfinished: () => Effect.succeed(Option.some(fixtures[0]!.cycle)),
        finish: (cycleId, state, updatedAt) => {
          finishedCycleIds.push(cycleId)
          const fx = byCycleId.get(cycleId)!
          return Effect.succeed({
            cycle: { ...fx.cycle, state, updatedAt },
            changed: true,
          })
        },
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
                    Effect.sync(() => {
                      canceledSymbols.push(byIntentId.get(intentId)!.symbol)
                      const base = makeFreshCancelReceipt(intentId, brokerOrderId, eodAt)
                      return cancelPhase === 'fresh' ? base : { ...base, phase: 'Replayed' as const }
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

      expect(canceledSymbols).toEqual(['NVDA'])
      expect(finishedCycleIds).toEqual([msft.cycle.identity.cycleId])
      if (cancelPhase === 'fresh') {
        expect(result).toMatchObject({
          _tag: 'PostMutationReconciliation',
          protectionReleaseCycleId: nvda.cycle.identity.cycleId,
        })
      } else {
        expect(result).toMatchObject({
          outcome: 'RECOVERED',
          action: 'COMPLETED',
          hasRemainingActiveCycles: true,
        })
      }
    },
  )

  test('later bound cycle PostMutationReconciliation early return flushes earlier queued release into shared reconciliation', async () => {
    const entryAt = '2026-09-04T15:00:02.000Z'
    const eodAt = '2026-09-04T19:56:00.000Z'
    const nvda = await buildSymbolCycleFixture({ symbol: 'NVDA', nonce: 91, entryAt, observedAt: eodAt })
    const msftRaw = await buildSymbolCycleFixture({
      symbol: 'MSFT',
      nonce: 92,
      entryAt,
      observedAt: eodAt,
      roundProtectionToCents: true,
    })
    const { terminalOutcome: _terminalOutcome, ...msftEntryIntentBase } = msftRaw.entryIntent
    const msftOpenIntent: Intent = {
      ...msftEntryIntentBase,
      state: IntentState.Acknowledged,
    }
    const msftRequestHash = Result.getOrThrow(
      canonicalHashV1Result(Result.getOrThrow(orderRequestBody(msftOpenIntent))),
    )
    const msft: SymbolCycleFixture = {
      ...msftRaw,
      document: {
        ...msftRaw.document,
        strategyDecision: {
          ...msftRaw.document.strategyDecision,
          evidence: {
            observation: {
              protocol: v61,
              manifest: { rangeEndAt: entryAt },
            },
          },
        },
      } as unknown as ExecutionDecisionDocument,
      entryIntent: msftOpenIntent,
      storedIntent: { ...msftRaw.storedIntent, intent: msftOpenIntent },
      submitEvent: { ...msftRaw.submitEvent, requestHash: msftRequestHash },
      parentOrder: {
        ...msftRaw.parentOrder,
        status: OrderStatus.New,
        filledQuantityAtoms: '0',
      },
    }
    const fixtures = [nvda, msft]
    const recon = makeExactRecon(
      eodAt,
      [nvda.position],
      [nvda.parentOrder, nvda.profitOrder, nvda.stopOrder, msft.parentOrder],
    )
    const byCycleId = new Map(fixtures.map((fx) => [fx.cycle.identity.cycleId, fx]))
    const byIntentId = new Map(fixtures.map((fx) => [fx.entryIntent.intentId, fx]))
    const canceledProtectionSymbols: string[] = []
    const canceledEntryIntentIds: string[] = []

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
                  Effect.sync(() => {
                    canceledProtectionSymbols.push(byIntentId.get(intentId)!.symbol)
                    return makeFreshCancelReceipt(intentId, brokerOrderId, eodAt)
                  }),
                cancel: (intentId: string, consistencyDelayMs: number) =>
                  Effect.sync(() => {
                    canceledEntryIntentIds.push(intentId)
                    const cancelEvent: MutationEvent = {
                      schemaVersion: 'bayn.paper-mutation-event.v1',
                      eventId: Result.getOrThrow(canonicalHashV1Result({ intentId, kind: 'cancel-accepted' })),
                      mutationId: Result.getOrThrow(canonicalHashV1Result({ intentId, kind: 'cancel-mutation' })),
                      intentId,
                      sequence: 2,
                      operation: MutationOperation.Cancel,
                      eventType: MutationEventType.CancelAccepted,
                      requestHash: '4'.repeat(64),
                      consistencyDelayMs,
                      brokerOrderId: msft.parentOrder.brokerOrderId,
                      occurredAt: eodAt,
                    }
                    return cancelEvent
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

    expect(canceledProtectionSymbols).toEqual(['NVDA'])
    expect(canceledEntryIntentIds).toEqual([msft.entryIntent.intentId])
    expect(result).toMatchObject({
      _tag: 'PostMutationReconciliation',
      logContext: { mutationAction: 'CANCEL', mutationPhase: 'CLOSE' },
    })
    if ('_tag' in result && result._tag === 'PostMutationReconciliation') {
      expect(result.protectionReleaseCycleId).toBeUndefined()
      expect(result.protectionExitOrigin).toBeUndefined()
      expect(result.cancellationConfirmationIntentId).toBeUndefined()
      expect(result.brokerRefreshRequired).toBeUndefined()
    }
  })
})
