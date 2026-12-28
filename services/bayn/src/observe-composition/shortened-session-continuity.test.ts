import { expect, test } from 'bun:test'
import { Effect, Result } from 'effect'
import { TestClock } from 'effect/testing'

import {
  AssetBorrowStatus,
  AssetClass,
  AssetExchange,
  AssetReadPurpose,
  AssetStatus,
  OrderCollection,
  OrderStatus,
} from '../broker/alpaca/model'
import { normalizeAssetResult, normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import { BrokerAccess, grantedCapitalAuthority, makeExecutionAuthority } from '../execution/authority'
import {
  Authority,
  IntentState,
  KillState,
  OrderSide,
  OrderType,
  TimeInForce,
  intentPlanSchemaVersion,
} from '../execution/contracts'
import { decideExecutionControllerRotation, decideExecutionControllerTick } from '../execution/controller'
import { planExecutionIntent } from '../execution/intents/domain'
import { legacyAuthorityStateSchemaVersion } from '../execution/legacy-wire'
import {
  executionCapitalLimitsFromPolicy,
  validateExecutionBrokerSubmitSnapshot,
} from '../execution/mutation-authority'
import { alpacaEntryProtectionMethod, decidePositionProtection } from '../execution/position-protection'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { makeReplayBroker, type ReplayBrokerConfig } from '../intraday-replay/broker'
import { jevMarketForSymbol } from '../jev/markets'
import { nativeJevCycleDraft, nativeJevFixture } from '../jev/native.test-support'
import { JevPurpose, jevManagedExitPlan } from '../jev/portfolio'
import { candidateJevProtocolV59Document, decodeChartJevProtocol } from '../jev/protocol'
import { regularEquitySessionCloseAt } from '../market-hours'
import { quantityScale } from '../quantity'
import { makeJevStrategyRuntime } from '../strategy'
import { currentEquityUniverse, intradaySourceTopics } from '../strategy/intraday-market'
import { provenance } from '../testing/runtime-fixtures'
import { resolveExecutionCycleCloseWindow } from './execution-window'

const sessionDate = '2026-12-24'
const earlyRegularCloseAt = '2026-12-24T18:00:00.000Z' // 13:00 ET on Christmas Eve
const entryAt = '2026-12-24T17:31:00.000Z' // 12:31 ET
const flattenWindowAt = '2026-12-24T17:55:00.000Z' // 12:55 ET (5m before early close)
const closeSubmitAt = '2026-12-24T17:56:00.000Z' // 12:56 ET
const afterEarlyCloseAt = '2026-12-24T18:01:00.000Z' // 13:01 ET (still before normal 16:00 ET close)

test('shortened 2026-12-24 session maintains submit -> failover -> reconcile -> cancel -> flatten -> post-close guard continuity', async () => {
  const calendar = Result.getOrThrow(
    normalizeMarketCalendarResult(
      [{ date: sessionDate, open: '09:30', close: '13:00', session_open: '0400', session_close: '1700' }],
      { start: sessionDate, end: sessionDate },
    ),
  )
  const regularCloseAt = regularEquitySessionCloseAt(calendar, sessionDate)
  if (regularCloseAt === undefined) throw new Error('Expected early regular close')
  expect(regularCloseAt).toBe(earlyRegularCloseAt)

  const protocol = Result.getOrThrow(decodeChartJevProtocol(candidateJevProtocolV59Document))
  const strategy = makeJevStrategyRuntime(protocol, provenance)
  const runId = 'a'.repeat(64)
  const accountId = `replay-${runId}`
  const generationHash = 'b'.repeat(64)
  const draft = nativeJevCycleDraft(protocol, calendar, accountId, generationHash)
  const policy = Result.getOrThrow(strategyExecutionRiskPolicy(accountId, strategy, BrokerEnvironment.Sandbox))
  const authorityState = {
    schemaVersion: legacyAuthorityStateSchemaVersion,
    generationHash,
    maximum: Authority.Execution,
    effective: Authority.Execution,
    kill: KillState.Clear,
    version: 1,
    updatedAt: entryAt,
  }
  const brokerIdentity = Result.getOrThrow(
    makeBrokerIdentity({
      schemaVersion: 'bayn.broker-identity.v2',
      provider: BrokerProvider.Alpaca,
      environment: BrokerEnvironment.Sandbox,
      accountId,
    }),
  )
  const rawAuthority = Result.getOrThrow(
    makeExecutionAuthority({
      brokerAccess: BrokerAccess.Mutation,
      brokerIdentity,
      capitalAuthority: grantedCapitalAuthority(generationHash),
      strategy: {
        name: strategy.definition.name,
        behaviorHash: strategy.provenance.strategy.behaviorHash,
        parameterHash: strategy.provenance.strategy.parameterHash,
        parameterSchemaVersion: strategy.provenance.strategy.parameterSchemaVersion,
      },
      observedAt: entryAt,
    }),
  )
  if (rawAuthority.brokerAccess !== BrokerAccess.Mutation) throw new Error('Expected mutation authority')
  const executionAuthority = rawAuthority
  const limits = executionCapitalLimitsFromPolicy(policy)

  const symbol = 'AAPL'
  const quantityAtoms = (1n * quantityScale).toString()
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
      entryAt,
    ),
  )

  const quoteAtMs = { current: Date.parse(entryAt) }
  const brokerConfig: ReplayBrokerConfig = {
    runId,
    sourceManifestHash: 'c'.repeat(64),
    openingCashMicros: '100000000000',
    protocol: {
      ...jevMarketForSymbol(symbol),
      maximumQuoteAgeMs: protocol.maximumQuoteAgeMs,
      executionModel: protocol.executionModel,
    },
    assumptions: { latencyMs: 1, slippageBps: 0, availableLiquidityPpm: 1_000_000, feeMultiplierPpm: 1_000_000 },
    fractionalTrading: false,
    shortingEnabled: true,
    assets: [asset],
    calendar: [{ date: sessionDate, open: '09:30', close: '13:00', session_open: '0400', session_close: '1700' }],
    advanceToArrival: (atMs) => TestClock.setTime(atMs),
    quoteAt: (ticker, atMs) => {
      const quoteTime = Math.min(atMs, quoteAtMs.current)
      const atIso = new Date(quoteTime).toISOString()
      return Effect.succeed({
        value: {
          provider: 'alpaca' as const,
          universeId: currentEquityUniverse.id,
          universeSymbolHash: currentEquityUniverse.symbolHash,
          feed: 'iex' as const,
          delayClass: jevMarketForSymbol(ticker).delayClass,
          marketSession: 'regular' as const,
          symbol: ticker,
          eventAt: atIso,
          ingestedAt: atIso,
          sourceTopic: intradaySourceTopics.quotes,
          sourcePartition: 0,
          sourceOffset: '1',
          schemaVersion: 1 as const,
          bidPrice: 199.9,
          askPrice: 200.0,
          bidSize: 100,
          askSize: 100,
        },
        availableAtMs: quoteTime,
        sequence: 1,
        recordHash: 'f'.repeat(64),
      })
    },
  }

  const managedFixture = nativeJevFixture(JevPurpose.Manage)
  if (managedFixture.portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed fixture')
  const basePlan = Result.getOrThrow(jevManagedExitPlan(managedFixture.portfolio))
  if (basePlan.schemaVersion !== 'bayn.jev-funded-exit-plan.v4') throw new Error('Expected v4 long exit plan')
  const entryPlan = {
    ...basePlan,
    levels: {
      ...basePlan.levels,
      symbol,
      stopPriceMicros: '198000000',
      stopLimitPriceMicros: '197600000',
      profitLimitPriceMicros: '204000000',
    },
  }

  // 1. Submit & fill protected bracket entry before early close.
  const entryCheckpoint = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(entryAt))
        const broker = yield* makeReplayBroker(brokerConfig)
        expect(alpacaEntryProtectionMethod(symbol, BigInt(quantityAtoms), entryAt, regularCloseAt)).toBe('BRACKET')
        const entryIntent = yield* planExecutionIntent(
          {
            schemaVersion: intentPlanSchemaVersion,
            strategyName: strategy.definition.name,
            cycleId: draft.identity.cycleId,
            decisionHash: 'd'.repeat(64),
            policyHash: 'e'.repeat(64),
            accountId,
            symbol,
            side: OrderSide.Buy,
            orderType: OrderType.Limit,
            timeInForce: TimeInForce.Day,
            quantityAtoms,
            limitPriceMicros: '200100000',
            notionalLimitMicros: '200100000',
            protection: {
              _tag: 'Bracket',
              stopPriceMicros: '198000000',
              stopLimitPriceMicros: '197600000',
              profitLimitPriceMicros: '204000000',
            },
            createdAt: entryAt,
          },
          { authority: authorityState },
        )
        const [acc, pos, ord, ast] = yield* Effect.all([
          broker.read.account,
          broker.read.positions,
          broker.read.orders({ status: OrderCollection.Open, limit: 500 }),
          broker.read.assetBySymbol(symbol, AssetReadPurpose.ExecutionAuthorization),
        ])
        Result.getOrThrow(
          validateExecutionBrokerSubmitSnapshot(
            executionAuthority,
            limits,
            entryIntent,
            {
              account: acc.value,
              asset: ast.value,
              positions: pos.value,
              openOrders: ord.value,
              accountObservedAt: acc.evidence.observedAt,
              positionsObservedAt: pos.evidence.observedAt,
              ordersObservedAt: ord.evidence.observedAt,
              positionsConfirmedAt: pos.evidence.observedAt,
              ordersConfirmedAt: ord.evidence.observedAt,
            },
            entryAt,
            {
              closeOnly: false,
              maximumCryptoEntryTakerFeeBps: null,
              maxBrokerStateAgeMs: policy.maxBrokerStateAgeMs,
              maxNetExposureMicros: policy.maxNetExposureMicros,
              currentDailyTradedNotionalMicros: '0',
              maxDailyTradedNotionalMicros: policy.maxDailyTradedNotionalMicros,
              dayStartEquityMicros: acc.value.equityMicros,
              peakEquityMicros: acc.value.equityMicros,
              maxDrawdownMicros: policy.maxDrawdownMicros,
              regularEquityCloseAt: regularCloseAt,
            },
          ),
        )
        const submitted = yield* broker.mutation.submit({
          ...entryIntent,
          state: IntentState.IoStarted,
          riskDecisionId: '1'.repeat(64),
        })
        expect(submitted.order.status).toBe(OrderStatus.Filled)
        expect(submitted.order.legs?.length).toBe(2)
        return yield* broker.checkpoint
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  )

  // 2. Simulate controller failover / release rotation while holding the open protected position.
  const controllerKey = '2'.repeat(64)
  const planHash = '3'.repeat(64)
  const predecessorState = {
    schemaVersion: 1 as const,
    active: true,
    epoch: 4,
    planHash,
    sourceRevision: '4'.repeat(40),
    initialSequence: 0,
    nextSequence: 7,
  }
  const rotated = Result.getOrThrow(
    decideExecutionControllerRotation(predecessorState, {
      schemaVersion: 'bayn.execution-controller-rotation.v1',
      deployment: {
        schemaVersion: 'bayn.execution-deployment-activation.v2',
        controllerKey,
        planHash,
        sourceRevision: '5'.repeat(40),
      },
      predecessor: {
        schemaVersion: 'bayn.execution-controller-deactivation.v1',
        controllerKey,
        epoch: 4,
        planHash,
        sourceRevision: predecessorState.sourceRevision,
      },
    }),
  )
  expect(rotated.state.epoch).toBe(5)
  expect(
    Result.getOrThrow(
      decideExecutionControllerTick(
        rotated.state,
        {
          schemaVersion: 'bayn.execution-controller-tick.v1',
          epoch: 4,
          sequence: 7,
        },
        controllerKey,
        rotated.state.sourceRevision,
      ),
    ),
  ).toEqual({ _tag: 'Ignored', reason: 'StaleEpoch' })

  // 3. Verify early-close flatten schedule fires at 12:55 ET (17:55Z), NOT 15:55 ET.
  const closeWindow = Result.getOrThrow(
    resolveExecutionCycleCloseWindow({
      executionCalendarSchemaVersion: calendar.schemaVersion,
      executionCloseAt: earlyRegularCloseAt,
      observedAt: flattenWindowAt,
      recoveryExpiresAt: null,
      sessionCloseStartLeadMs: protocol.flattenBeforeCloseMinutes * 60_000,
      sessionCloseSubmitLeadMs: protocol.hardFlatBeforeCloseMinutes * 60_000,
    }),
  )
  expect(closeWindow.startAt).toBe(flattenWindowAt)
  expect(closeWindow.expiresAt).toBe(earlyRegularCloseAt)

  // 4. Restore broker, reconcile open position & legs, cancel protection, flatten close-only, verify flat.
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(entryCheckpoint.observedAt))
        const broker = yield* makeReplayBroker({
          ...brokerConfig,
          restoreCheckpoint: { value: entryCheckpoint, expectedHash: entryCheckpoint.checkpointHash },
        })
        const positionsBefore = yield* broker.read.positions
        const openBefore = yield* broker.read.orders({ status: OrderCollection.Open, limit: 500 })
        expect(positionsBefore.value).toHaveLength(1)
        expect(positionsBefore.value[0]?.quantityAtoms).toBe(quantityAtoms)
        expect(openBefore.value).toHaveLength(2)

        const armed = {
          _tag: 'Armed' as const,
          intentId: 'protection',
          method: 'BRACKET' as const,
          quantityAtoms: BigInt(quantityAtoms),
          stopPriceMicros: 198_000_000n,
          stopLimitPriceMicros: 197_600_000n,
          profitLimitPriceMicros: 204_000_000n,
        }
        expect(
          decidePositionProtection({
            plan: entryPlan,
            entry: { _tag: 'Settled' },
            quantityAtoms: BigInt(quantityAtoms),
            protection: armed,
            exitDue: true,
            observedAt: flattenWindowAt,
            regularCloseAt,
          }),
        ).toEqual({ _tag: 'CancelProtection', intentId: 'protection' })

        for (let i = 0; i < 4; i++) {
          const remaining = yield* broker.read.orders({ status: OrderCollection.Open, limit: 500 })
          if (remaining.value.length === 0) break
          yield* broker.mutation.cancel(remaining.value[0]!.brokerOrderId)
        }
        const openAfterCancel = yield* broker.read.orders({ status: OrderCollection.Open, limit: 500 })
        expect(openAfterCancel.value).toHaveLength(0)

        expect(
          decidePositionProtection({
            plan: entryPlan,
            entry: { _tag: 'Settled' },
            quantityAtoms: BigInt(quantityAtoms),
            protection: { _tag: 'Absent' },
            exitDue: true,
            observedAt: closeSubmitAt,
            regularCloseAt,
          }),
        ).toEqual({ _tag: 'Liquidate', quantityAtoms: BigInt(quantityAtoms) })

        quoteAtMs.current = Date.parse(closeSubmitAt)
        yield* TestClock.setTime(Date.parse(closeSubmitAt))
        const closeIntent = yield* planExecutionIntent(
          {
            schemaVersion: intentPlanSchemaVersion,
            strategyName: strategy.definition.name,
            cycleId: draft.identity.cycleId,
            decisionHash: 'd'.repeat(64),
            policyHash: 'e'.repeat(64),
            accountId,
            symbol,
            side: OrderSide.Sell,
            orderType: OrderType.Limit,
            timeInForce: TimeInForce.Day,
            quantityAtoms,
            limitPriceMicros: '199900000',
            notionalLimitMicros: '199900000',
            replanGenerationHash: 'f'.repeat(64),
            createdAt: closeSubmitAt,
          },
          { authority: authorityState },
        )
        const [acc, pos, ord, ast] = yield* Effect.all([
          broker.read.account,
          broker.read.positions,
          broker.read.orders({ status: OrderCollection.Open, limit: 500 }),
          broker.read.assetBySymbol(symbol, AssetReadPurpose.ExecutionAuthorization),
        ])
        Result.getOrThrow(
          validateExecutionBrokerSubmitSnapshot(
            executionAuthority,
            limits,
            closeIntent,
            {
              account: acc.value,
              asset: ast.value,
              positions: pos.value,
              openOrders: ord.value,
              accountObservedAt: acc.evidence.observedAt,
              positionsObservedAt: pos.evidence.observedAt,
              ordersObservedAt: ord.evidence.observedAt,
              positionsConfirmedAt: pos.evidence.observedAt,
              ordersConfirmedAt: ord.evidence.observedAt,
            },
            closeSubmitAt,
            {
              closeOnly: true,
              maximumCryptoEntryTakerFeeBps: null,
              maxBrokerStateAgeMs: policy.maxBrokerStateAgeMs,
              maxNetExposureMicros: policy.maxNetExposureMicros,
              currentDailyTradedNotionalMicros: '200100000',
              maxDailyTradedNotionalMicros: policy.maxDailyTradedNotionalMicros,
              dayStartEquityMicros: acc.value.equityMicros,
              peakEquityMicros: acc.value.equityMicros,
              maxDrawdownMicros: policy.maxDrawdownMicros,
              regularEquityCloseAt: regularCloseAt,
            },
          ),
        )
        const closed = yield* broker.mutation.submit({
          ...closeIntent,
          state: IntentState.IoStarted,
          riskDecisionId: '6'.repeat(64),
        })
        expect(closed.order.status).toBe(OrderStatus.Filled)
        expect((yield* broker.read.positions).value.filter((p) => BigInt(p.quantityAtoms) !== 0n)).toHaveLength(0)
        expect((yield* broker.read.orders({ status: OrderCollection.Open, limit: 500 })).value).toHaveLength(0)

        // 5. After early close (13:01 ET, still before 16:00 ET), native equity protection is refused.
        expect(alpacaEntryProtectionMethod(symbol, BigInt(quantityAtoms), afterEarlyCloseAt, regularCloseAt)).toBe(
          'APPLICATION',
        )
        expect(
          decidePositionProtection({
            plan: entryPlan,
            entry: { _tag: 'Settled' },
            quantityAtoms: BigInt(quantityAtoms),
            protection: { _tag: 'Absent' },
            exitDue: false,
            observedAt: afterEarlyCloseAt,
            regularCloseAt,
          }),
        ).toEqual({ _tag: 'Wait', reason: 'APPLICATION_ONLY' })
        expect(
          decidePositionProtection({
            plan: entryPlan,
            entry: { _tag: 'Settled' },
            quantityAtoms: BigInt(quantityAtoms),
            protection: { _tag: 'Absent' },
            exitDue: true,
            observedAt: afterEarlyCloseAt,
            regularCloseAt,
          }),
        ).toEqual({ _tag: 'Liquidate', quantityAtoms: BigInt(quantityAtoms) })
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  )
})
