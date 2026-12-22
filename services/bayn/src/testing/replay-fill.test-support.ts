import assert from 'node:assert/strict'
import { Effect, Result } from 'effect'
import { TestClock } from 'effect/testing'
import { AssetBorrowStatus, AssetClass, AssetExchange, AssetStatus, OrderStatus } from '../broker/alpaca/model'
import { normalizeAssetResult } from '../broker/alpaca/normalizers'
import { BrokerEnvironment } from '../broker/identity'
import { CycleState } from '../cycle/model'
import { makeInitialCycle } from '../cycle/store/decisions'
import { DecisionConstruction } from '../decision-construction'
import {
  Authority,
  IntentState,
  KillState,
  OrderSide,
  RiskOutcome,
  intentPlanSchemaVersion,
} from '../execution/contracts'
import { decideRiskTransition, planExecutionIntent } from '../execution/intents/domain'
import { nextIntentState } from '../execution/intents/lifecycle'
import { legacyAuthorityStateSchemaVersion } from '../execution/legacy-wire'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { makeReplayBroker, type ReplayBrokerConfig } from '../intraday-replay/broker'
import { jevMarketForSymbol } from '../jev/markets'
import type { flatJevPortfolioAt, nativeJevCycleDraft } from '../jev/native.test-support'
import type { JevProtocol } from '../jev/protocol'
import type { compileJevEntry } from '../jev/runtime'
import { observedQuoteAt, type StreamingProjection } from '../market-data/streaming/projection'
import type { StreamingVerifiedMarketSnapshot } from '../market-data/streaming/snapshot'
import { buildCompiledCycleDecision } from '../observe-composition/decision-builder'
import type { ReconciliationPassResult } from '../reconciler'
import { constructExecutionDecision, constructObserveShadowDecision } from '../shadow-decision'
import { decodeExecutionDecisionDocument } from '../shadow-decision-contract'
import { makeJevStrategyRuntime } from '../strategy'
import { TargetPlanStatus } from '../target-planner'
import { provenance } from './runtime-fixtures'

export const replayFill = async (input: {
  scenario: 'late' | 'open'
  draft: ReturnType<typeof nativeJevCycleDraft>
  portfolio: Result.Result.Success<ReturnType<typeof flatJevPortfolioAt>>
  pricing: StreamingVerifiedMarketSnapshot
  compiled: Result.Result.Success<ReturnType<typeof compileJevEntry>>
  protocol: JevProtocol
  projection: Pick<StreamingProjection, 'quoteHistory'>
  persist: <T>(value: T) => Promise<T>
}) => {
  const { draft, portfolio, pricing, compiled, protocol, projection, persist } = input
  const { brokerState } = portfolio
  const { account } = brokerState
  const { sessionDate, calendar } = pricing.manifest
  const strategy = makeJevStrategyRuntime(protocol, provenance)
  const policy = Result.getOrThrow(strategyExecutionRiskPolicy(account.accountId, strategy, BrokerEnvironment.Sandbox))
  const evaluatedAt = new Date().toISOString()
  const authority = {
    schemaVersion: legacyAuthorityStateSchemaVersion,
    generationHash: compiled.decision.evidence.observation.authorityGenerationHash,
    maximum: Authority.Execution,
    effective: Authority.Execution,
    kill: KillState.Clear,
    version: 1,
    updatedAt: evaluatedAt,
  }
  const reconciliation: ReconciliationPassResult = {
    brokerState,
    report: {
      reconciliation: brokerState.reconciliation,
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
    riskContext: {
      tradingDate: sessionDate,
      authority,
      authorityObservedAt: evaluatedAt,
      unknownMutationCount: 0,
      dailyTradedNotionalMicros: '0',
      dayStartEquityMicros: account.equityMicros,
      peakEquityMicros: account.equityMicros,
    },
  }
  const decision = await Effect.runPromise(
    buildCompiledCycleDecision(
      {
        authorityGenerationHash: authority.generationHash,
        cycle: { ...makeInitialCycle(draft, account.observedAt), state: CycleState.Active },
        executionModel: protocol.executionModel,
        policy,
        reconcile: Effect.succeed(reconciliation),
        strategy,
      },
      { authorityRequirement: Authority.Execution, documentMode: Authority.Execution },
      { ...compiled, signalDate: draft.identity.executionSessionDate },
      { schemaVersion: 'bayn.observe-decision-facts.v2', calendar: { value: calendar }, reconciliation, evaluatedAt },
    ).pipe(
      Effect.provideService(DecisionConstruction, {
        observe: constructObserveShadowDecision,
        execution: constructExecutionDecision,
      }),
    ),
  )
  const document = Result.getOrThrow(decodeExecutionDecisionDocument(await persist(decision)))
  assert.ok(document.dispatchable, JSON.stringify(document.riskBlock))
  if (input.scenario === 'late') {
    assert.ok(BigInt(compiled.maximumBuyQuantityAtoms['NVDA']!) > 0n)
    assert.equal(document.plannerInput?.entryRestriction, 'P2_SHADOW_ONLY')
    assert.equal(document.targetPlan.status, TargetPlanStatus.NoTrade)
    assert.deepEqual(document.targetPlan.intentTargets, [])
    assert.deepEqual(document.orderedIntentIds, [])
    assert.deepEqual(document.deltaRisk, [])
    return 0
  }
  assert.equal(document.plannerInput?.entryRestriction, undefined)
  assert.equal(document.orderedIntentIds.length, 1)
  const [target] = document.targetPlan.intentTargets
  const [risk] = document.deltaRisk
  assert.ok(target && risk && risk.protection)
  const approval = risk.evaluation.decision
  assert.equal(approval.outcome, RiskOutcome.Approved)
  const intent = await Effect.runPromise(
    planExecutionIntent(
      {
        schemaVersion: intentPlanSchemaVersion,
        ...target,
        notionalLimitMicros: risk.notionalLimitMicros,
        limitPriceMicros: risk.limitPriceMicros,
        protection: risk.protection,
        createdAt: document.createdAt,
      },
      { authority },
    ),
  )
  assert.equal(intent.intentId, document.orderedIntentIds[0])
  const approved = decideRiskTransition(intent, approval)
  assert.equal(approved?.state, IntentState.Approved)
  const state = nextIntentState(approved.state, { type: 'START_SUBMIT' })
  assert.equal(state, IntentState.IoStarted)
  const { symbol } = intent
  assert.equal(symbol, 'AAPL')
  assert.equal(intent.side, OrderSide.Sell)
  assert.equal(intent.quantityAtoms, '359000000000')
  const asset = Result.getOrThrow(
    normalizeAssetResult(
      {
        id: '12345678-1234-4234-8234-123456789abc',
        symbol,
        class: AssetClass.UsEquity,
        exchange: AssetExchange.Nasdaq,
        status: AssetStatus.Active,
        tradable: true,
        marginable: true,
        shortable: true,
        fractionable: false,
        borrow_status: AssetBorrowStatus.EasyToBorrow,
      },
      symbol,
      evaluatedAt,
    ),
  )
  const config: ReplayBrokerConfig = {
    runId: account.accountId.slice('replay-'.length),
    sourceManifestHash: pricing.manifest.contentHash,
    openingCashMicros: account.cashMicros,
    protocol: {
      ...jevMarketForSymbol(symbol),
      maximumQuoteAgeMs: protocol.maximumQuoteAgeMs,
      executionModel: protocol.executionModel,
    },
    assumptions: { latencyMs: 1, slippageBps: 0, availableLiquidityPpm: 1_000_000, feeMultiplierPpm: 1_000_000 },
    fractionalTrading: false,
    shortingEnabled: true,
    assets: [asset],
    calendar: [{ date: sessionDate, open: '09:30', close: '16:00', session_open: '0930', session_close: '1600' }],
    quoteAt: (ticker, at, source) => Effect.succeed(observedQuoteAt(projection, ticker, at, source)),
  }
  const deadline = Math.min(Date.parse(approval.expiresAt), Date.parse(document.expiresAt))
  const checkpoint = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const broker = yield* makeReplayBroker(config)
        assert.equal(intent.accountId, broker.accountId)
        assert.ok(Date.now() < deadline, 'Approval expired before submission')
        const { order } = yield* broker.mutation.submit({ ...intent, state, riskDecisionId: approval.decisionId })
        assert.ok(order.submittedAt)
        const remaining = deadline - Date.parse(order.submittedAt)
        assert.ok(remaining > 0, 'Submitted after approval expired')
        assert.equal(order.status, OrderStatus.Filled)
        assert.equal(order.filledQuantityAtoms, intent.quantityAtoms)
        assert.equal(order.legs?.length, 2)
        console.log('Replay fill', symbol, intent.side, intent.quantityAtoms, 'atoms, approval remaining ms', remaining)
        return yield* broker.checkpoint
      }),
    ),
  )
  const value = await persist(checkpoint)
  const restored = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(checkpoint.observedAt))
        const broker = yield* makeReplayBroker({
          ...config,
          restoreCheckpoint: { value, expectedHash: checkpoint.checkpointHash },
        })
        return yield* broker.checkpoint
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  )
  assert.deepEqual(restored.state, checkpoint.state)
  assert.equal(restored.state.fills.length, 1)
  return restored.state.fills.length
}
