import assert from 'node:assert/strict'
import { Effect, Result } from 'effect'
import { TestClock } from 'effect/testing'
import {
  AssetBorrowStatus,
  AssetClass,
  AssetExchange,
  AssetStatus,
  AssetReadPurpose,
  OrderCollection,
  OrderStatus,
} from '../broker/alpaca/model'
import { normalizeAssetResult } from '../broker/alpaca/normalizers'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import { CycleState } from '../cycle/model'
import { makeInitialCycle } from '../cycle/store/decisions'
import { DecisionConstruction } from '../decision-construction'
import { BrokerAccess, grantedCapitalAuthority, makeExecutionAuthority } from '../execution/authority'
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
import {
  executionCapitalLimitsFromPolicy,
  validateExecutionBrokerSubmitSnapshot,
} from '../execution/mutation-authority'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { makeReplayBroker, type ReplayBrokerConfig } from '../intraday-replay/broker'
import { jevMarketForSymbol } from '../jev/markets'
import type { flatJevPortfolioAt, nativeJevCycleDraft } from '../jev/native.test-support'
import type { JevProtocol } from '../jev/protocol'
import type { compileJevEntry } from '../jev/runtime'
import { observedQuoteAt, type StreamingProjection } from '../market-data/streaming/projection'
import type { StreamingVerifiedMarketSnapshot } from '../market-data/streaming/snapshot'
import { regularEquitySessionCloseAt } from '../market-hours'
import { buildCompiledCycleDecision } from '../observe-composition/decision-builder'
import { quantityScale } from '../quantity'
import type { ReconciliationPassResult } from '../reconciler'
import { constructExecutionDecision, constructObserveShadowDecision } from '../shadow-decision'
import { decodeExecutionDecisionDocument } from '../shadow-decision-contract'
import { makeJevStrategyRuntime } from '../strategy'
import { priceNumberToMicros } from '../strategy/execution-model/fixed-point'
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
  assert.equal(document.targetPlan.status, TargetPlanStatus.Planned)
  assert.equal(document.targetPlan.intentTargets.length, 1)
  assert.equal(document.deltaRisk.length, 1)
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
  assert.equal(symbol, input.scenario === 'late' ? 'NVDA' : 'AAPL')
  assert.equal(intent.side, input.scenario === 'late' ? OrderSide.Buy : OrderSide.Sell)
  assert.equal(intent.quantityAtoms, '358000000000')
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
  console.log('Replay pricing', {
    symbol,
    quoteAt: compiled.entryQuotes[symbol]?.eventAt,
    evaluatedAt,
    verifiedAt: new Date().toISOString(),
    expiresAt: approval.expiresAt,
  })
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
  const restoredOutcome = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(checkpoint.observedAt))
        const broker = yield* makeReplayBroker({
          ...config,
          advanceToArrival: (atMs) => TestClock.setTime(atMs),
          restoreCheckpoint: { value, expectedHash: checkpoint.checkpointHash },
        })
        const restored = yield* broker.checkpoint
        assert.deepEqual(restored.state, checkpoint.state)
        assert.equal(restored.state.fills.length, 1)

        // Prove post-restart continuity: reconcile state, cancel protective legs, guard & submit close-only flatten.
        const openBefore = yield* broker.read.orders({ status: OrderCollection.Open, limit: 500 })
        assert.equal(openBefore.value.length, 2, 'Restored bracket must expose both working protective legs')
        const positionsBefore = yield* broker.read.positions
        assert.equal(positionsBefore.value.length, 1, 'Restored broker must hold the filled entry position')
        const heldQty = BigInt(positionsBefore.value[0]!.quantityAtoms)
        const expectedSignedQty =
          intent.side === OrderSide.Buy ? BigInt(intent.quantityAtoms) : -BigInt(intent.quantityAtoms)
        assert.equal(heldQty, expectedSignedQty, 'Restored position must match the filled entry quantity')

        for (let attempt = 0; attempt < 4; attempt++) {
          const remainingOpen = yield* broker.read.orders({ status: OrderCollection.Open, limit: 500 })
          if (remainingOpen.value.length === 0) break
          yield* broker.mutation.cancel(remainingOpen.value[0]!.brokerOrderId)
        }
        const openAfterCancel = yield* broker.read.orders({ status: OrderCollection.Open, limit: 500 })
        assert.equal(openAfterCancel.value.length, 0, 'Canceling protection must clear all working legs')

        const closeSide = intent.side === OrderSide.Buy ? OrderSide.Sell : OrderSide.Buy
        const latestQuote = observedQuoteAt(projection, symbol, Date.parse(checkpoint.observedAt), null)
        assert.ok(latestQuote, 'Close-only flatten requires a quote')
        const closePrice = Result.getOrThrow(
          closeSide === OrderSide.Sell
            ? priceNumberToMicros(latestQuote.value.bidPrice, 'bid', 'DOWN')
            : priceNumberToMicros(latestQuote.value.askPrice, 'ask', 'UP'),
        )
        const closeNotional =
          (BigInt(intent.quantityAtoms) * closePrice + (closeSide === OrderSide.Buy ? quantityScale - 1n : 0n)) /
          quantityScale
        const closeIntent = yield* planExecutionIntent(
          {
            schemaVersion: intentPlanSchemaVersion,
            strategyName: intent.strategyName,
            cycleId: intent.cycleId,
            decisionHash: intent.decisionHash,
            policyHash: intent.policyHash,
            accountId: intent.accountId,
            symbol,
            side: closeSide,
            orderType: intent.orderType,
            timeInForce: intent.timeInForce,
            quantityAtoms: intent.quantityAtoms,
            limitPriceMicros: closePrice.toString(),
            notionalLimitMicros: closeNotional.toString(),
            replanGenerationHash: 'f'.repeat(64),
            createdAt: checkpoint.observedAt,
          },
          { authority },
        )
        const [reconciledAccount, reconciledPositions, reconciledOrders, reconciledAsset] = yield* Effect.all([
          broker.read.account,
          broker.read.positions,
          broker.read.orders({ status: OrderCollection.Open, limit: 500 }),
          broker.read.assetBySymbol(symbol, AssetReadPurpose.ExecutionAuthorization),
        ])
        const regularEquityCloseAt = regularEquitySessionCloseAt(calendar, sessionDate)
        const brokerIdentity = Result.getOrThrow(
          makeBrokerIdentity({
            schemaVersion: 'bayn.broker-identity.v2',
            provider: BrokerProvider.Alpaca,
            environment: BrokerEnvironment.Sandbox,
            accountId: intent.accountId,
          }),
        )
        const executionAuthority = Result.getOrThrow(
          makeExecutionAuthority({
            brokerAccess: BrokerAccess.Mutation,
            brokerIdentity,
            capitalAuthority: grantedCapitalAuthority(authority.generationHash),
            strategy: {
              name: strategy.definition.name,
              behaviorHash: strategy.provenance.strategy.behaviorHash,
              parameterHash: strategy.provenance.strategy.parameterHash,
              parameterSchemaVersion: strategy.provenance.strategy.parameterSchemaVersion,
            },
            observedAt: checkpoint.observedAt,
          }),
        )
        if (executionAuthority.brokerAccess !== BrokerAccess.Mutation) {
          throw new Error('Expected mutation execution authority')
        }
        Result.getOrThrow(
          validateExecutionBrokerSubmitSnapshot(
            executionAuthority,
            executionCapitalLimitsFromPolicy(policy),
            closeIntent,
            {
              account: reconciledAccount.value,
              asset: reconciledAsset.value,
              positions: reconciledPositions.value,
              openOrders: reconciledOrders.value,
              accountObservedAt: reconciledAccount.evidence.observedAt,
              positionsObservedAt: reconciledPositions.evidence.observedAt,
              ordersObservedAt: reconciledOrders.evidence.observedAt,
              positionsConfirmedAt: reconciledPositions.evidence.observedAt,
              ordersConfirmedAt: reconciledOrders.evidence.observedAt,
            },
            checkpoint.observedAt,
            {
              closeOnly: true,
              maximumCryptoEntryTakerFeeBps: null,
              maxBrokerStateAgeMs: policy.maxBrokerStateAgeMs,
              maxNetExposureMicros: policy.maxNetExposureMicros,
              currentDailyTradedNotionalMicros: intent.notionalLimitMicros,
              maxDailyTradedNotionalMicros: policy.maxDailyTradedNotionalMicros,
              dayStartEquityMicros: reconciledAccount.value.equityMicros,
              peakEquityMicros: reconciledAccount.value.equityMicros,
              maxDrawdownMicros: policy.maxDrawdownMicros,
              ...(regularEquityCloseAt === undefined ? {} : { regularEquityCloseAt }),
            },
          ),
        )
        const closeSubmitted = yield* broker.mutation.submit({
          ...closeIntent,
          state: IntentState.IoStarted,
          riskDecisionId: approval.decisionId,
        })
        assert.equal(closeSubmitted.order.status, OrderStatus.Filled)
        assert.equal(closeSubmitted.order.filledQuantityAtoms, intent.quantityAtoms)
        const flatPositions = yield* broker.read.positions
        const flatOrders = yield* broker.read.orders({ status: OrderCollection.Open, limit: 500 })
        assert.equal(flatPositions.value.filter((p) => BigInt(p.quantityAtoms) !== 0n).length, 0)
        assert.equal(flatOrders.value.length, 0)
        const finalCheckpoint = yield* broker.checkpoint
        return { checkpoint: finalCheckpoint }
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  )
  const finalValue = await persist(restoredOutcome.checkpoint)
  const finalRestored = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(restoredOutcome.checkpoint.observedAt))
        const broker = yield* makeReplayBroker({
          ...config,
          restoreCheckpoint: { value: finalValue, expectedHash: restoredOutcome.checkpoint.checkpointHash },
        })
        const positions = yield* broker.read.positions
        const openOrders = yield* broker.read.orders({ status: OrderCollection.Open, limit: 500 })
        return { checkpoint: yield* broker.checkpoint, positions: positions.value, openOrders: openOrders.value }
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  )
  assert.deepEqual(finalRestored.checkpoint.state, restoredOutcome.checkpoint.state)
  assert.equal(finalRestored.checkpoint.state.fills.length, 2)
  assert.equal(finalRestored.positions.filter((position) => BigInt(position.quantityAtoms) !== 0n).length, 0)
  assert.equal(finalRestored.openOrders.length, 0)
  return finalRestored.checkpoint.state.fills.length
}
