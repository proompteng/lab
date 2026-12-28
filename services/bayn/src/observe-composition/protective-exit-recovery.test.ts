import { describe, expect, test } from 'bun:test'
import { Effect, Option, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { orderRequestBody } from '../broker/alpaca-mutations/decisions'
import { BrokerMutation, MutationOperation } from '../broker/alpaca-mutations/model'
import {
  AccountStatus,
  AssetClass,
  AssetExchange,
  BrokerRead,
  OrderClass,
  OrderSide as BrokerOrderSide,
  OrderStatus as BrokerOrderStatus,
  OrderType as BrokerOrderType,
  PositionSide,
  TimeInForce as BrokerTimeInForce,
  type Account as BrokerAccount,
  type Order as BrokerOrder,
  type Position as BrokerPosition,
} from '../broker/alpaca/model'
import { verifyProtectionGroup } from '../broker/alpaca/protection-group'
import { alpacaOrderStatusToContract } from '../broker/alpaca/wire-adapters'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import {
  BrokerAccess,
  grantedCapitalAuthority,
  makeExecutionAuthority,
  type ExecutionCapitalLimits,
} from '../execution/authority'
import { brokerAssetFixture } from '../execution/broker-state-cache.fixture'
import { validateExecutionBrokerSubmitSnapshot } from '../execution/mutation-authority'
import { makeCycleExecutionPolicyFromModel } from '../cycle/construction'
import { AutonomousCycleSchema, CycleState, type AutonomousCycle } from '../cycle/model'
import { makeExecutionCycleClosure } from '../db/execution-cycle-closure'
import {
  Authority,
  DiscrepancyKind,
  IntentState,
  KillState,
  OrderSide,
  OrderStatus,
  OrderType,
  ReconciliationStatus,
  TerminalOutcome,
  TimeInForce,
  intentPlanSchemaVersion,
  isBracketProtection,
  type Intent,
  type Order,
  type Position,
} from '../execution/contracts'
import { CycleRunnerError } from '../cycle/runner/model'
import { ExecutionFailure, cancel as coordinatorCancel, recover as coordinatorRecover } from '../execution/coordinator'
import { IntentStore, IntentStoreError, planExecutionIntent, type StoredIntent } from '../execution/intents/domain'
import { legacyCycleClosureSchemaVersion, legacyRiskStateSchemaVersion } from '../execution/legacy-wire'
import { MutationEventType, MutationStore, type MutationEvent } from '../execution/mutations/model'
import { makeExecutionRiskPolicy } from '../execution/risk-policy'
import { WriterFence } from '../execution/writer-fence'
import { bindCycleExecutionSession } from '../execution-session'
import { canonicalHashV1Result } from '../hash'
import { nativeJevFixture } from '../jev/native.test-support'
import { JevPositionStore, JevPurpose, decodeJevPortfolio } from '../jev/portfolio'
import { shortNativeEntryFixture } from '../jev/short-entry.test-support'
import type { IntradayMarketDataService } from '../market-data/intraday/model'
import { quantityScale } from '../quantity'
import type { ReconciliationPassResult } from '../reconciler'
import { reconciledStateHash } from '../reconciliation/broker-model'
import type { Policy } from '../risk'
import type { ExecutionDecisionDocument } from '../shadow-decision-contract'
import { nativeAlphaDecisionFixture } from '../strategy/intraday-alpha/alpha-decision.test-support'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { TargetPlanStatus } from '../target-planner/model'
import { withFixtureIntentStore, withFixtureMutationStore } from '../testing/execution-stores.test-support'
import { fixtureRuntime } from '../testing/runtime-fixtures'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { utcInstantFromEpochMillis } from '../time'
import { classifyApprovedProtectionIntent, classifyOcoRawLegState } from './multi-symbol-protection-machine'
import { readPreparedExecutionIntents } from './mutation-intent-interpreter'
import { advancePositionProtection } from './position-protection-interpreter'
import { isPartialTarget } from './stop-residual'

const unexpected = () => Effect.die(new Error('unexpected test call'))

const submitAcceptedEvent = (
  intent: Intent,
  brokerOrderId: string,
  occurredAt: string,
  consistencyDelayMs = 5_000,
): MutationEvent => ({
  schemaVersion: 'bayn.paper-mutation-event.v1',
  eventId: 'a'.repeat(64),
  mutationId: 'b'.repeat(64),
  intentId: intent.intentId,
  sequence: 2,
  operation: MutationOperation.Submit,
  eventType: MutationEventType.SubmitAccepted,
  requestHash: Result.getOrThrow(canonicalHashV1Result(Result.getOrThrow(orderRequestBody(intent)))),
  consistencyDelayMs,
  brokerOrderId,
  occurredAt,
})

const submitUnknownEvent = (intent: Intent, occurredAt: string, consistencyDelayMs = 5_000): MutationEvent => ({
  schemaVersion: 'bayn.paper-mutation-event.v1',
  eventId: 'c'.repeat(64),
  mutationId: 'd'.repeat(64),
  intentId: intent.intentId,
  sequence: 2,
  operation: MutationOperation.Submit,
  eventType: MutationEventType.SubmitUnknown,
  requestHash: Result.getOrThrow(canonicalHashV1Result(Result.getOrThrow(orderRequestBody(intent)))),
  consistencyDelayMs,
  occurredAt,
})

const buildJevV7OcoFixture = async (params: {
  readonly symbol: 'NFLX' | 'INTC'
  readonly short: boolean
  readonly totalShares: number
  readonly partialShares: bigint
  readonly policyOverrides?: Partial<Policy>
}) => {
  const { symbol, short, totalShares, partialShares } = params
  const accountId = short ? 'prot-rec-short-acct' : 'prot-rec-long-acct'
  const entryAt = '2026-09-04T14:30:32.000Z'
  const baseAt = utcInstantFromEpochMillis(Date.parse(entryAt) + 11_000)
  const native = nativeJevFixture(JevPurpose.Manage, entryAt, accountId)
  const shortOpening = short ? Result.getOrThrow(shortNativeEntryFixture(accountId)) : undefined
  const basePlan = short
    ? shortOpening?.decision.exitPolicy.plans['AAPL']
    : native.portfolio.purpose === JevPurpose.Manage
      ? native.portfolio.exitPolicy.plans['AAPL']
      : undefined
  if (basePlan === undefined) throw new Error('Expected base Jev exit plan')
  const maxQtyAtoms = (BigInt(totalShares) * quantityScale).toString()
  const plan = {
    ...basePlan,
    maximumQuantityAtoms: maxQtyAtoms,
    levels: { ...basePlan.levels, symbol },
  }
  const entryPriceMicros = short
    ? (plan.levels as { readonly minimumEntryPriceMicros: string }).minimumEntryPriceMicros
    : (plan.levels as { readonly maximumEntryPriceMicros: string }).maximumEntryPriceMicros
  const entryNotionalMicros = (BigInt(totalShares) * BigInt(entryPriceMicros)).toString()
  const basePolicy = Result.getOrThrow(makeExecutionRiskPolicy(accountId, native.protocol.universe))
  const policy: Policy = {
    ...basePolicy,
    maxOrderNotionalMicros: '250000000000',
    maxSymbolExposureMicros: '250000000000',
    maxGrossExposureMicros: '250000000000',
    maxNetExposureMicros: '250000000000',
    ...(basePolicy.maxDailyTradedNotionalMicros === null
      ? { maxDailyTradedNotionalMicros: null }
      : { maxDailyTradedNotionalMicros: '500000000000' }),
    ...params.policyOverrides,
  } as Policy
  const policyHash = Result.getOrThrow(canonicalHashV1Result(policy))
  const generationHash = native.draft.identity.qualificationRunId
  const executionPolicy = Result.getOrThrow(makeCycleExecutionPolicyFromModel(native.protocol.executionModel))
  const entryDecisionHash = Result.getOrThrow(
    canonicalHashV1Result({ symbol, short, totalShares, partialShares: partialShares.toString() }),
  )
  const cycle: AutonomousCycle = Schema.decodeUnknownSync(AutonomousCycleSchema)({
    ...native.draft,
    identity: { ...native.draft.identity, accountId, executionPolicy },
    window: {
      ...native.draft.window,
      executionCloseAt: '2026-09-04T20:00:00.000Z',
    },
    bindings: {
      snapshotId: native.snapshot.manifest.snapshotId,
      decisionHash: entryDecisionHash,
    },
    state: CycleState.Active,
    stateVersion: 1,
    createdAt: entryAt,
    updatedAt: baseAt,
  })
  const makeRecon = (
    observedAt: string,
    positions: readonly Position[],
    orders: readonly Order[],
    protectionGroups?: ReconciliationPassResult['protectionGroups'],
  ): ReconciliationPassResult => {
    const account = {
      ...native.portfolio.brokerState.account,
      accountId,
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
        tradingDate: cycle.identity.executionSessionDate,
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
      ...(protectionGroups === undefined ? {} : { protectionGroups }),
    } as unknown as ReconciliationPassResult
  }
  const baseRecon = makeRecon(entryAt, [], [])
  const executionSession = Result.getOrThrow(
    bindCycleExecutionSession({
      cycle,
      executionSessionDate: cycle.identity.executionSessionDate,
      calendar: native.snapshot.manifest.calendar,
      executionModel: native.protocol.executionModel,
      planningBrokerState: {
        observedAt: entryAt,
        contentHash: baseRecon.brokerState.reconciliation.contentHash,
      },
    }),
  )
  const entryProtection = short
    ? ({
        _tag: 'EquityShortBracket',
        stopPriceMicros: plan.levels.stopPriceMicros,
        stopLimitPriceMicros: plan.levels.stopLimitPriceMicros,
        profitLimitPriceMicros: plan.levels.profitLimitPriceMicros,
      } as const)
    : ({
        _tag: 'Bracket',
        stopPriceMicros: plan.levels.stopPriceMicros,
        stopLimitPriceMicros: plan.levels.stopLimitPriceMicros,
        profitLimitPriceMicros: plan.levels.profitLimitPriceMicros,
      } as const)
  const entryIntent = await Effect.runPromise(
    planExecutionIntent(
      {
        schemaVersion: 'bayn.intent-plan.v3',
        strategyName: 'jev',
        cycleId: cycle.identity.cycleId,
        decisionHash: cycle.bindings.decisionHash!,
        policyHash,
        accountId,
        symbol,
        side: short ? OrderSide.Sell : OrderSide.Buy,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: maxQtyAtoms,
        limitPriceMicros: entryPriceMicros,
        notionalLimitMicros: entryNotionalMicros,
        protection: entryProtection,
        createdAt: entryAt,
      },
      { authority: baseRecon.riskContext.authority! },
    ),
  )
  const exitPolicy = {
    ...(native.portfolio.purpose === JevPurpose.Manage ? native.portfolio.exitPolicy : {}),
    plans: { [symbol]: plan },
  }
  const { unknownOrderCount: _u, ...baseRiskState } = baseRecon.brokerState
  const document = {
    contentHash: entryDecisionHash,
    createdAt: entryAt,
    submissionCutoffAt: utcInstantFromEpochMillis(Date.parse(entryAt) + 10_000),
    orderedIntentIds: [entryIntent.intentId],
    bindings: {
      cycleId: cycle.identity.cycleId,
      qualificationRunId: cycle.identity.qualificationRunId,
      accountId,
      strategyProtocolHash: cycle.identity.strategyProtocolHash,
      authorityGenerationHash: generationHash,
      strategyDecisionHash: cycle.bindings.decisionHash!,
      policyHash,
      snapshotId: native.snapshot.manifest.snapshotId,
    },
    executionSession,
    targetPlan: {
      intentTargets: [{ symbol, side: entryIntent.side, quantityAtoms: entryIntent.quantityAtoms }],
    },
    strategyDecision: {
      schemaVersion: 'bayn.jev-entry-target.v7',
      exitPolicy,
    },
    deltaRisk: [
      {
        facts: {
          state: {
            schemaVersion: legacyRiskStateSchemaVersion,
            ...baseRiskState,
            executionSession,
          },
        },
      },
    ],
  } as unknown as ExecutionDecisionDocument
  const makePosition = (observedAt: string, qtyAtoms: bigint = partialShares): Position => {
    const signedAtoms = short ? -qtyAtoms : qtyAtoms
    const valueMicros = (signedAtoms * BigInt(entryPriceMicros)) / quantityScale
    return {
      schemaVersion: 'bayn.position.v2',
      accountId,
      symbol,
      quantityAtoms: signedAtoms.toString(),
      averageEntryPriceMicros: entryPriceMicros,
      costBasisMicros: valueMicros.toString(),
      marketPriceMicros: entryPriceMicros,
      marketValueMicros: valueMicros.toString(),
      unrealizedPnlMicros: '0',
      observedAt,
    }
  }
  const makeEntryOrder = (observedAt: string, status: OrderStatus, filledAtoms: bigint): Order => ({
    schemaVersion: 'bayn.order.v3',
    accountId,
    brokerOrderId: `${symbol.toLowerCase()}-entry-parent`,
    clientOrderId: entryIntent.clientOrderId,
    intentId: entryIntent.intentId,
    symbol,
    side: entryIntent.side,
    orderType: OrderType.Limit,
    timeInForce: TimeInForce.Day,
    quantityAtoms: entryIntent.quantityAtoms,
    filledQuantityAtoms: filledAtoms.toString(),
    limitPriceMicros: entryPriceMicros,
    status,
    observedAt,
  })
  const makePortfolio = (recon: ReconciliationPassResult, qty: bigint, protectionDisposalsAtoms: bigint = 0n) => {
    const absQty = qty < 0n ? -qty : qty
    const decoded = Result.getOrThrow(
      decodeJevPortfolio({
        purpose: JevPurpose.Manage,
        brokerState: recon.brokerState,
        entryDecisionHash,
        exitPolicy,
        protectionIntentIds: [],
        exitRequestedAt: null,
        profitExitRequested: false,
        entryIntentIds: [entryIntent.intentId],
        entryFills: [
          {
            schemaVersion: 'bayn.fill.v2',
            accountId,
            fillId: `${symbol.toLowerCase()}-partial-fill`,
            brokerOrderId: `${symbol.toLowerCase()}-entry-parent`,
            clientOrderId: entryIntent.clientOrderId,
            intentId: entryIntent.intentId,
            symbol,
            side: entryIntent.side,
            quantityAtoms: absQty.toString(),
            priceAtoms: (BigInt(entryPriceMicros) * 1_000n).toString(),
            feeMicros: '0',
            occurredAt: entryAt,
          },
        ],
        entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
        protectionDisposals: {
          quantityAtoms: protectionDisposalsAtoms.toString(),
          costBasisMicros: ((protectionDisposalsAtoms * BigInt(entryPriceMicros)) / quantityScale).toString(),
        },
      }),
    )
    if (decoded.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
    return decoded
  }
  const makeMarketData = (bidPrice: number, askPrice: number): IntradayMarketDataService => ({
    check: Effect.void,
    verifyReference: () => Effect.die(new Error('unexpected verifyReference')),
    loadSnapshot: (query) =>
      Effect.sync(() => {
        const raw = makeIntradayMomentumTestSnapshot(
          native.protocol,
          { ...query, archiveWatermarks: [] },
          { [symbol]: 0 },
        )
        return streamingFixtureFromRaw(
          {
            ...raw,
            quotes: raw.quotes.map((quote) => ({
              ...quote,
              feed: 'iex' as const,
              bidPrice,
              askPrice,
              bidSize: 500,
              askSize: 500,
              eventAt: baseAt,
              ingestedAt: baseAt,
            })),
          },
          query,
        ).snapshot
      }),
  })
  const entryMid = Number(entryPriceMicros) / 1_000_000
  const entryDecision = {
    decisionId: '1'.repeat(64),
    intentId: entryIntent.intentId,
    outcome: 'APPROVED' as const,
    reasonCodes: [],
    evaluatedAt: entryAt,
    expiresAt: utcInstantFromEpochMillis(Date.parse(entryAt) + 10_000),
    policyHash,
    inputHash: '2'.repeat(64),
    metrics: {
      orderNotionalMicros: entryNotionalMicros,
      postTradeSymbolExposureMicros: entryNotionalMicros,
      postTradeGrossExposureMicros: entryNotionalMicros,
      postTradeNetExposureMicros: short ? `-${entryNotionalMicros}` : entryNotionalMicros,
      postTradeDailyTradedNotionalMicros: entryNotionalMicros,
      dailyLossMicros: '0',
      drawdownMicros: '0',
      openOrderCount: 0,
      intentAgeMs: 0,
      brokerStateAgeMs: 0,
      marketDataAgeMs: 0,
      adverseSlippageBps: 0,
    },
    contentHash: '3'.repeat(64),
    schemaVersion: 'bayn.risk-decision.v2' as const,
  }
  const makeOcoIntent = (
    qtyAtoms: bigint,
    state: IntentState,
    clientOrderId: string,
    intentId: string,
    createdAt = baseAt,
  ): Intent => ({
    ...entryIntent,
    intentId,
    clientOrderId,
    side: short ? OrderSide.Buy : OrderSide.Sell,
    orderType: OrderType.Limit,
    quantityAtoms: qtyAtoms.toString(),
    limitPriceMicros: plan.levels.profitLimitPriceMicros,
    notionalLimitMicros: (
      (qtyAtoms * BigInt(plan.levels.profitLimitPriceMicros) + (short ? quantityScale - 1n : 0n)) /
      quantityScale
    ).toString(),
    state,
    createdAt,
    protection: {
      _tag: short ? 'EquityShortOco' : 'Oco',
      stopPriceMicros: plan.levels.stopPriceMicros,
      stopLimitPriceMicros: plan.levels.stopLimitPriceMicros,
      profitLimitPriceMicros: plan.levels.profitLimitPriceMicros,
      entryDecisionHash: document.contentHash,
    },
  })
  return {
    accountId,
    generationHash,
    entryAt,
    baseAt,
    native,
    policy,
    policyHash,
    cycle,
    document,
    plan,
    entryIntent,
    entryDecision,
    entryPriceMicros,
    entryMid,
    makeRecon,
    makePosition,
    makeEntryOrder,
    makePortfolio,
    makeMarketData,
    makeOcoIntent,
  }
}

describe('protective exit and flat-at-close recovery', () => {
  test('Failure 1: terminal Acknowledged protection order respects consistencyDelayMs before RECOVER_SUBMIT', async () => {
    const partialAtoms = 100n * quantityScale
    const fx = await buildJevV7OcoFixture({
      symbol: 'NFLX',
      short: false,
      totalShares: 200,
      partialShares: partialAtoms,
    })
    const terminalEntry: StoredIntent = {
      intent: { ...fx.entryIntent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Canceled },
      decision: fx.entryDecision as never,
      stateVersion: 4,
      updatedAt: fx.baseAt,
    }
    const ackOcoIntent = fx.makeOcoIntent(partialAtoms, IntentState.Acknowledged, 'nflx-term-oco', '9'.repeat(64))
    const ackOco: StoredIntent = {
      intent: ackOcoIntent,
      stateVersion: 2,
      updatedAt: fx.baseAt,
    }
    const submitEvent = submitAcceptedEvent(ackOcoIntent, 'oco-broker-term-1', fx.baseAt, 5_000)
    const earlyAt = utcInstantFromEpochMillis(Date.parse(fx.baseAt) + 1_000)
    const dueAt = utcInstantFromEpochMillis(Date.parse(fx.baseAt) + 5_000)
    const terminalOcoOrder: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId: fx.accountId,
      brokerOrderId: 'oco-broker-term-1',
      clientOrderId: ackOcoIntent.clientOrderId,
      intentId: ackOcoIntent.intentId,
      symbol: 'NFLX',
      side: OrderSide.Sell,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: partialAtoms.toString(),
      filledQuantityAtoms: partialAtoms.toString(),
      limitPriceMicros: fx.plan.levels.profitLimitPriceMicros,
      status: OrderStatus.Filled,
      observedAt: earlyAt,
    }
    const reconEarly = fx.makeRecon(
      earlyAt,
      [],
      [fx.makeEntryOrder(earlyAt, OrderStatus.Canceled, partialAtoms), terminalOcoOrder],
    )
    const reconDue = fx.makeRecon(
      dueAt,
      [],
      [fx.makeEntryOrder(dueAt, OrderStatus.Canceled, partialAtoms), terminalOcoOrder],
    )

    const runAt = (at: string, recon: ReconciliationPassResult, submit: MutationEvent | undefined) =>
      Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(at))
          return yield* advancePositionProtection({
            input: {
              accountId: fx.accountId,
              authorityGenerationHash: fx.generationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy: fixtureRuntime,
              intradayMarketData: fx.makeMarketData(fx.entryMid - 0.01, fx.entryMid + 0.01),
            },
            cycle: fx.cycle,
            document: fx.document,
            protocol: fx.native.protocol,
            policy: fx.policy,
            reconciliation: recon,
            capability: { _tag: 'Mutation', executionProgram: { cancelProtectionOrder: unexpected } as never },
            closeDue: false,
            closeExpiresAt: fx.cycle.window.executionCloseAt,
          })
        }).pipe(
          withFixtureIntentStore({
            read: () => Effect.succeed(Option.some(terminalEntry)),
            protectionForCycle: () => Effect.succeed([terminalEntry, ackOco]),
            commitClosing: () => Effect.die('must not commit duplicate protection while recovery is pending'),
          }),
          withFixtureMutationStore({
            latest: (id, op) =>
              Effect.succeed(id === ackOcoIntent.intentId && op === MutationOperation.Submit ? submit : undefined),
          }),
          Effect.provideService(JevPositionStore, {
            read: () => Effect.succeed(fx.makePortfolio(recon, partialAtoms)),
          }),
          Effect.provide(TestClock.layer()),
        ),
      )

    // First prove the real coordinator boundary rejects a premature recovery at T0 + 1000ms.
    const prematureCoordinator = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(earlyAt))
        return yield* Effect.result(coordinatorRecover(ackOcoIntent.intentId, MutationOperation.Submit))
      }).pipe(
        Effect.provideService(IntentStore, { read: () => Effect.succeed(Option.some(ackOco)) } as never),
        Effect.provideService(MutationStore, {
          latest: (_id: string, op: MutationOperation) =>
            Effect.succeed(op === MutationOperation.Submit ? submitEvent : undefined),
        } as never),
        Effect.provideService(BrokerRead, { orderByClientId: unexpected } as never),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(Result.isFailure(prematureCoordinator)).toBe(true)
    if (Result.isFailure(prematureCoordinator)) {
      expect(prematureCoordinator.failure.failure).toBe(ExecutionFailure.RecoveryTooEarly)
    }

    // At T0 + 1000ms, advancePositionProtection must wait on backoff instead of emitting RECOVER_SUBMIT.
    expect(await runAt(earlyAt, reconEarly, submitEvent)).toEqual({
      _tag: 'Step',
      step: {
        _tag: 'Wait',
        observedAt: earlyAt,
        waitReason: 'PROTECTION_RECOVERY_BACKOFF',
      },
    })

    // Without a submit event, wait for reconciliation rather than crashing.
    expect(await runAt(earlyAt, reconEarly, undefined)).toEqual({
      _tag: 'Step',
      step: {
        _tag: 'Wait',
        observedAt: earlyAt,
        waitReason: 'PROTECTION_AWAITING_RECONCILIATION',
      },
    })

    // Once consistencyDelayMs has elapsed at T0 + 5000ms, RECOVER_SUBMIT is emitted.
    expect(await runAt(dueAt, reconDue, submitEvent)).toEqual({
      _tag: 'Step',
      step: {
        _tag: 'Execute',
        action: 'RECOVER_SUBMIT',
        intentId: ackOcoIntent.intentId,
        observedAt: dueAt,
      },
    })
  })

  test('Failure 2: untouched Approved entry in workingEntries never emits invalid CANCEL and allows sibling close', async () => {
    const raw = await nativeAlphaDecisionFixture({ accountId: 'prot-rec-multi-sym-acct' })
    const cycle = {
      ...raw.cycle,
      bindings: {
        ...raw.cycle.bindings,
        decisionHash: raw.document.contentHash,
        snapshotId: raw.document.bindings.snapshotId,
      },
    }
    const allPrepared = await Effect.runPromise(
      readPreparedExecutionIntents(raw.document).pipe(
        withFixtureIntentStore({ read: () => Effect.succeed(Option.none()) }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
      ),
    )
    const bracketEntries = allPrepared.filter((item) => isBracketProtection(item.intent.protection))
    expect(bracketEntries.length).toBeGreaterThanOrEqual(2)
    const entryA = bracketEntries[0]!
    const entryB = bracketEntries[1]!
    const closeAt = cycle.window.executionCloseAt
    const t1 = utcInstantFromEpochMillis(Date.parse(closeAt) - 60_000)

    const filledA: StoredIntent = {
      intent: { ...entryA.intent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Filled },
      decision: entryA.riskBinding.evaluation.decision as never,
      stateVersion: 4,
      updatedAt: t1,
    }
    const untouchedApprovedB: StoredIntent = {
      intent: { ...entryB.intent, state: IntentState.Approved },
      decision: entryB.riskBinding.evaluation.decision as never,
      stateVersion: 1,
      updatedAt: t1,
    }

    // Prove the real coordinator cancel boundary rejects canceling an untouched Approved entry.
    const invalidCancel = await Effect.runPromise(
      Effect.result(coordinatorCancel(entryB.intent.intentId, 1_000)).pipe(
        Effect.provideService(IntentStore, { read: () => Effect.succeed(Option.some(untouchedApprovedB)) } as never),
        Effect.provideService(MutationStore, { latest: () => Effect.void } as never),
        Effect.provideService(BrokerMutation, { cancel: unexpected } as never),
        Effect.provideService(WriterFence, { transaction: <A, E, R>(eff: Effect.Effect<A, E, R>) => eff } as never),
      ),
    )
    expect(Result.isFailure(invalidCancel)).toBe(true)
    if (Result.isFailure(invalidCancel)) {
      expect(invalidCancel.failure.failure).toBe(ExecutionFailure.InvalidState)
    }

    const shortA = entryA.intent.side === OrderSide.Sell
    const qtyA = BigInt(entryA.intent.quantityAtoms)
    const signedA = shortA ? -qtyA : qtyA
    const notionalA = ((signedA * BigInt(entryA.intent.limitPriceMicros)) / quantityScale).toString()
    const posA: Position = {
      schemaVersion: 'bayn.position.v2',
      accountId: cycle.identity.accountId,
      symbol: entryA.intent.symbol,
      quantityAtoms: signedA.toString(),
      averageEntryPriceMicros: entryA.intent.limitPriceMicros,
      costBasisMicros: notionalA,
      marketPriceMicros: entryA.intent.limitPriceMicros,
      marketValueMicros: notionalA,
      unrealizedPnlMicros: '0',
      observedAt: t1,
    }
    const protA = entryA.intent.protection
    if (!isBracketProtection(protA)) throw new Error('Expected bracket protection')
    const exitSideA = shortA ? OrderSide.Buy : OrderSide.Sell
    const openProfitA: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId: cycle.identity.accountId,
      brokerOrderId: 'profit-a-open',
      clientOrderId: `${entryA.intent.clientOrderId}-tp`,
      intentId: entryA.intent.intentId,
      parentBrokerOrderId: 'parent-a',
      symbol: entryA.intent.symbol,
      side: exitSideA,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: qtyA.toString(),
      filledQuantityAtoms: '0',
      limitPriceMicros: protA.profitLimitPriceMicros,
      status: OrderStatus.New,
      observedAt: t1,
    }
    const openStopA: Order = {
      ...openProfitA,
      brokerOrderId: 'stop-a-open',
      clientOrderId: `${entryA.intent.clientOrderId}-sl`,
      orderType: OrderType.StopLimit,
      stopPriceMicros: protA.stopPriceMicros,
      limitPriceMicros: protA.stopLimitPriceMicros,
    }
    const account = { ...raw.reconciliation.brokerState.account, observedAt: t1 }
    const sortedOrders = [openProfitA, openStopA].toSorted((l, r) => l.brokerOrderId.localeCompare(r.brokerOrderId))
    const stateHash = Result.getOrThrow(
      reconciledStateHash({
        account,
        positions: [posA],
        positionsObservedAt: t1,
        orders: sortedOrders,
        ordersObservedAt: t1,
        accountingHash: raw.reconciliation.brokerState.accountingHash,
      }),
    )
    const recon: ReconciliationPassResult = {
      ...raw.reconciliation,
      brokerState: {
        ...raw.reconciliation.brokerState,
        account,
        positions: [posA],
        orders: sortedOrders,
        positionsObservedAt: t1,
        ordersObservedAt: t1,
        unknownOrderCount: 0,
        reconciliation: {
          ...raw.reconciliation.brokerState.reconciliation,
          expectedHash: stateHash,
          observedHash: stateHash,
          reconciledAt: t1,
          status: ReconciliationStatus.Exact,
          discrepancies: [],
        },
      },
      report: {
        ...raw.reconciliation.report,
        reconciliation: {
          ...raw.reconciliation.report.reconciliation,
          expectedHash: stateHash,
          observedHash: stateHash,
          reconciledAt: t1,
          status: ReconciliationStatus.Exact,
          discrepancies: [],
        },
        metrics: { ...raw.reconciliation.report.metrics, accountingExact: true },
      },
      riskContext: {
        ...raw.reconciliation.riskContext,
        unknownMutationCount: 0,
      },
    }

    const canceledCalls: string[] = []
    const storeById = new Map<string, StoredIntent>([
      [filledA.intent.intentId, filledA],
      [untouchedApprovedB.intent.intentId, untouchedApprovedB],
    ])
    const runClose = (
      entryBRecord: StoredIntent,
      entryBMutations: { readonly submit?: MutationEvent; readonly cancel?: MutationEvent },
      capability: { readonly _tag: 'Mutation'; readonly executionProgram: never } | { readonly _tag: 'RecoveryOnly' },
    ) => {
      const map = new Map(storeById)
      map.set(entryBRecord.intent.intentId, entryBRecord)
      return Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(t1))
          return yield* advancePositionProtection({
            input: {
              accountId: cycle.identity.accountId,
              authorityGenerationHash: raw.document.bindings.authorityGenerationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy: fixtureRuntime,
            },
            cycle,
            document: raw.document,
            protocol: raw.reconciliation.riskContext.authority
              ? (raw.document.strategyDecision as never)
              : (undefined as never),
            policy: raw.riskPolicy,
            reconciliation: recon,
            capability:
              capability._tag === 'RecoveryOnly'
                ? capability
                : {
                    _tag: 'Mutation',
                    executionProgram: {
                      cancelProtectionOrder: (intentId: string, brokerOrderId: string) =>
                        Effect.sync(() => {
                          canceledCalls.push(`${intentId}:${brokerOrderId}`)
                          return { _tag: 'Accepted' as const, phase: 'Fresh' as const, receipt: {} as never }
                        }),
                    } as never,
                  },
            closeDue: true,
            closeExpiresAt: closeAt,
          })
        }).pipe(
          withFixtureIntentStore({
            read: (id) => Effect.succeed(Option.fromUndefinedOr(map.get(id))),
            protectionForCycle: () => Effect.succeed([filledA]),
          }),
          withFixtureMutationStore({
            latest: (id, op) =>
              Effect.succeed(
                id === entryBRecord.intent.intentId
                  ? op === MutationOperation.Submit
                    ? entryBMutations.submit
                    : entryBMutations.cancel
                  : undefined,
              ),
          }),
          Effect.provideService(JevPositionStore, { read: unexpected }),
          Effect.provide(TestClock.layer()),
        ),
      )
    }

    // Untouched Approved entry B must be skipped so entry A's bracket protection is canceled immediately.
    const result = await runClose(untouchedApprovedB, {}, { _tag: 'Mutation', executionProgram: undefined as never })
    expect(result._tag).toBe('PostMutationReconciliation')
    expect(canceledCalls).toEqual([`${filledA.intent.intentId}:profit-a-open`])

    // Unknown entry B submission must recover (or wait on backoff), never emit CANCEL.
    const unknownEntryB: StoredIntent = {
      ...untouchedApprovedB,
      intent: { ...untouchedApprovedB.intent, state: IntentState.Unknown },
    }
    const unknownSubmit = submitUnknownEvent(
      unknownEntryB.intent,
      utcInstantFromEpochMillis(Date.parse(t1) - 1_000),
      5_000,
    )
    expect(
      await runClose(
        unknownEntryB,
        { submit: unknownSubmit },
        { _tag: 'Mutation', executionProgram: undefined as never },
      ),
    ).toEqual({
      _tag: 'Step',
      step: {
        _tag: 'Wait',
        observedAt: t1,
        waitReason: 'PROTECTION_RECOVERY_BACKOFF',
      },
    })
    const dueUnknownSubmit = submitUnknownEvent(
      unknownEntryB.intent,
      utcInstantFromEpochMillis(Date.parse(t1) - 10_000),
      5_000,
    )
    expect(
      await runClose(
        unknownEntryB,
        { submit: dueUnknownSubmit },
        { _tag: 'Mutation', executionProgram: undefined as never },
      ),
    ).toEqual({
      _tag: 'Step',
      step: {
        _tag: 'Execute',
        action: 'RECOVER_SUBMIT',
        intentId: unknownEntryB.intent.intentId,
        observedAt: t1,
      },
    })

    // Acknowledged entry B under RecoveryOnly waits PROTECTION_RECOVERY_ONLY instead of emitting CANCEL.
    const ackEntryB: StoredIntent = {
      ...untouchedApprovedB,
      intent: { ...untouchedApprovedB.intent, state: IntentState.Acknowledged },
    }
    const ackSubmit = submitAcceptedEvent(
      ackEntryB.intent,
      'entry-b-broker',
      utcInstantFromEpochMillis(Date.parse(t1) - 10_000),
    )
    expect(await runClose(ackEntryB, { submit: ackSubmit }, { _tag: 'RecoveryOnly' })).toEqual({
      _tag: 'Step',
      step: {
        _tag: 'Wait',
        observedAt: t1,
        waitReason: 'PROTECTION_RECOVERY_ONLY',
      },
    })
  })

  test('Failure 3: stale/duplicate Approved protection intents are skipped and exact intent submits with close lease', async () => {
    const partialAtoms = 60n * quantityScale
    const staleAtoms = 100n * quantityScale
    const fx = await buildJevV7OcoFixture({
      symbol: 'NFLX',
      short: false,
      totalShares: 200,
      partialShares: partialAtoms,
    })
    const terminalEntry: StoredIntent = {
      intent: { ...fx.entryIntent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Canceled },
      decision: fx.entryDecision as never,
      stateVersion: 4,
      updatedAt: fx.baseAt,
    }
    const futureExpiry = utcInstantFromEpochMillis(Date.parse(fx.baseAt) + 120_000)
    const staleApprovedOco: StoredIntent = {
      intent: fx.makeOcoIntent(staleAtoms, IntentState.Approved, 'nflx-stale-100', '7'.repeat(64)),
      decision: { ...fx.entryDecision, expiresAt: futureExpiry } as never,
      stateVersion: 1,
      updatedAt: fx.baseAt,
    }
    const exactApprovedOco: StoredIntent = {
      intent: fx.makeOcoIntent(partialAtoms, IntentState.Approved, 'nflx-exact-60', '6'.repeat(64)),
      decision: { ...fx.entryDecision, expiresAt: futureExpiry } as never,
      stateVersion: 1,
      updatedAt: fx.baseAt,
    }

    // Pure disposition checks for new skip reasons.
    expect(
      classifyApprovedProtectionIntent({
        closeDue: false,
        observedAt: fx.baseAt,
        closeExpiresAt: fx.cycle.window.executionCloseAt,
        decisionExpiresAt: futureExpiry,
        recoveryOnly: false,
        expectedExposureAtoms: partialAtoms,
        intentQuantityAtoms: staleAtoms,
        hasOpenSymbolExitOrder: false,
      }),
    ).toEqual({ _tag: 'Skip', reason: 'exposure-mismatch' })
    expect(
      classifyApprovedProtectionIntent({
        closeDue: false,
        observedAt: fx.baseAt,
        closeExpiresAt: fx.cycle.window.executionCloseAt,
        decisionExpiresAt: futureExpiry,
        recoveryOnly: false,
        expectedExposureAtoms: 0n,
        intentQuantityAtoms: staleAtoms,
        hasOpenSymbolExitOrder: false,
      }),
    ).toEqual({ _tag: 'Skip', reason: 'exposure-mismatch' })
    expect(
      classifyApprovedProtectionIntent({
        closeDue: false,
        observedAt: fx.baseAt,
        closeExpiresAt: fx.cycle.window.executionCloseAt,
        decisionExpiresAt: futureExpiry,
        recoveryOnly: false,
        expectedExposureAtoms: partialAtoms,
        intentQuantityAtoms: partialAtoms,
        hasOpenSymbolExitOrder: true,
      }),
    ).toEqual({ _tag: 'Skip', reason: 'open-exit-exists' })

    // A) Flat after restart: stale 100-share Approved OCO is skipped and cycle completes cleanly.
    const flatRecon = fx.makeRecon(fx.baseAt, [], [fx.makeEntryOrder(fx.baseAt, OrderStatus.Canceled, 0n)])
    const flatResult = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(fx.baseAt))
        return yield* advancePositionProtection({
          input: {
            accountId: fx.accountId,
            authorityGenerationHash: fx.generationHash,
            reconciliationIntervalMs: 30_000,
            reconciliationPassTimeoutMs: 30_000,
            strategy: fixtureRuntime,
            intradayMarketData: fx.makeMarketData(fx.entryMid - 0.01, fx.entryMid + 0.01),
          },
          cycle: fx.cycle,
          document: fx.document,
          protocol: fx.native.protocol,
          policy: fx.policy,
          reconciliation: flatRecon,
          capability: { _tag: 'Mutation', executionProgram: { cancelProtectionOrder: unexpected } as never },
          closeDue: false,
          closeExpiresAt: fx.cycle.window.executionCloseAt,
        })
      }).pipe(
        withFixtureIntentStore({
          read: () => Effect.succeed(Option.some(terminalEntry)),
          protectionForCycle: () => Effect.succeed([terminalEntry, staleApprovedOco]),
        }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        Effect.provideService(JevPositionStore, { read: unexpected }),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(flatResult).toEqual({ _tag: 'Step', step: { _tag: 'Complete', observedAt: fx.baseAt } })

    // B) 60-share position with stale 100-share Approved OCO: skips stale intent and arms fresh 60-share OCO.
    const partialRecon = fx.makeRecon(
      fx.baseAt,
      [fx.makePosition(fx.baseAt, partialAtoms)],
      [fx.makeEntryOrder(fx.baseAt, OrderStatus.Canceled, partialAtoms)],
    )
    const portfolio = fx.makePortfolio(partialRecon, partialAtoms)
    let committed: Intent | undefined
    const rearmed = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(fx.baseAt))
        return yield* advancePositionProtection({
          input: {
            accountId: fx.accountId,
            authorityGenerationHash: fx.generationHash,
            reconciliationIntervalMs: 30_000,
            reconciliationPassTimeoutMs: 30_000,
            strategy: fixtureRuntime,
            intradayMarketData: fx.makeMarketData(fx.entryMid - 0.01, fx.entryMid + 0.01),
          },
          cycle: fx.cycle,
          document: fx.document,
          protocol: fx.native.protocol,
          policy: fx.policy,
          reconciliation: partialRecon,
          capability: { _tag: 'Mutation', executionProgram: { cancelProtectionOrder: unexpected } as never },
          closeDue: false,
          closeExpiresAt: fx.cycle.window.executionCloseAt,
        })
      }).pipe(
        withFixtureIntentStore({
          read: () => Effect.succeed(Option.some(terminalEntry)),
          protectionForCycle: () => Effect.succeed([terminalEntry, staleApprovedOco]),
          commitClosing: (planned, risk) =>
            Effect.sync(() => {
              committed = planned
              return {
                record: {
                  intent: { ...planned, state: IntentState.Approved, riskDecisionId: risk.decisionId },
                  decision: risk,
                  stateVersion: 1,
                  updatedAt: fx.baseAt,
                },
                deduplicated: false,
              }
            }),
        }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        Effect.provideService(JevPositionStore, { read: () => Effect.succeed(portfolio) }),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(committed?.quantityAtoms).toBe(partialAtoms.toString())
    expect(committed?.intentId).not.toBe(staleApprovedOco.intent.intentId)
    expect(rearmed._tag).toBe('Step')

    // C) Exact 60-share Approved OCO submits with the close lease submitExpiresAt (decision.expiresAt is enforced at final submit).
    expect(
      classifyApprovedProtectionIntent({
        closeDue: false,
        observedAt: fx.baseAt,
        closeExpiresAt: fx.cycle.window.executionCloseAt,
        decisionExpiresAt: fx.baseAt,
        recoveryOnly: false,
        expectedExposureAtoms: partialAtoms,
        intentQuantityAtoms: partialAtoms,
        hasOpenSymbolExitOrder: false,
      }),
    ).toEqual({ _tag: 'Skip', reason: 'decision-expired' })
    const submitClamped = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(fx.baseAt))
        return yield* advancePositionProtection({
          input: {
            accountId: fx.accountId,
            authorityGenerationHash: fx.generationHash,
            reconciliationIntervalMs: 30_000,
            reconciliationPassTimeoutMs: 30_000,
            strategy: fixtureRuntime,
            intradayMarketData: fx.makeMarketData(fx.entryMid - 0.01, fx.entryMid + 0.01),
          },
          cycle: fx.cycle,
          document: fx.document,
          protocol: fx.native.protocol,
          policy: fx.policy,
          reconciliation: partialRecon,
          capability: { _tag: 'Mutation', executionProgram: { cancelProtectionOrder: unexpected } as never },
          closeDue: false,
          closeExpiresAt: fx.cycle.window.executionCloseAt,
        })
      }).pipe(
        withFixtureIntentStore({
          read: () => Effect.succeed(Option.some(terminalEntry)),
          protectionForCycle: () => Effect.succeed([terminalEntry, exactApprovedOco]),
        }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        Effect.provideService(JevPositionStore, { read: () => Effect.succeed(portfolio) }),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(submitClamped).toEqual({
      _tag: 'Step',
      step: {
        _tag: 'Execute',
        action: 'SUBMIT',
        intentId: exactApprovedOco.intent.intentId,
        observedAt: fx.baseAt,
        submitExpiresAt: fx.cycle.window.executionCloseAt,
      },
    })

    // D) Existing armed OCO prevents submitting or committing a duplicate Approved OCO after restart.
    const existingOcoIntent = fx.makeOcoIntent(
      partialAtoms,
      IntentState.Acknowledged,
      'existing-exit-client-1',
      '5'.repeat(64),
    )
    const existingOcoRecord: StoredIntent = {
      intent: existingOcoIntent,
      stateVersion: 2,
      updatedAt: fx.baseAt,
    }
    const existingOpenExit: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId: fx.accountId,
      brokerOrderId: 'existing-exit-1',
      clientOrderId: existingOcoIntent.clientOrderId,
      intentId: existingOcoIntent.intentId,
      symbol: 'NFLX',
      side: OrderSide.Sell,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: partialAtoms.toString(),
      filledQuantityAtoms: '0',
      limitPriceMicros: fx.plan.levels.profitLimitPriceMicros,
      status: OrderStatus.New,
      observedAt: fx.baseAt,
    }
    const existingOpenStop: Order = {
      ...existingOpenExit,
      brokerOrderId: 'existing-exit-stop-1',
      clientOrderId: `${existingOcoIntent.clientOrderId}-sl`,
      parentBrokerOrderId: existingOpenExit.brokerOrderId,
      orderType: OrderType.StopLimit,
      stopPriceMicros: fx.plan.levels.stopPriceMicros,
      limitPriceMicros: fx.plan.levels.stopLimitPriceMicros,
    }
    const openExitRecon = fx.makeRecon(
      fx.baseAt,
      [fx.makePosition(fx.baseAt, partialAtoms)],
      [fx.makeEntryOrder(fx.baseAt, OrderStatus.Canceled, partialAtoms), existingOpenExit, existingOpenStop],
    )
    const openExitResult = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(fx.baseAt))
        return yield* advancePositionProtection({
          input: {
            accountId: fx.accountId,
            authorityGenerationHash: fx.generationHash,
            reconciliationIntervalMs: 30_000,
            reconciliationPassTimeoutMs: 30_000,
            strategy: fixtureRuntime,
            intradayMarketData: fx.makeMarketData(fx.entryMid - 0.01, fx.entryMid + 0.01),
          },
          cycle: fx.cycle,
          document: fx.document,
          protocol: fx.native.protocol,
          policy: fx.policy,
          reconciliation: openExitRecon,
          capability: { _tag: 'Mutation', executionProgram: { cancelProtectionOrder: unexpected } as never },
          closeDue: false,
          closeExpiresAt: fx.cycle.window.executionCloseAt,
        })
      }).pipe(
        withFixtureIntentStore({
          read: () => Effect.succeed(Option.some(terminalEntry)),
          protectionForCycle: () => Effect.succeed([terminalEntry, existingOcoRecord, exactApprovedOco]),
          commitClosing: () => Effect.die('must not commit duplicate protection while OCO is open'),
        }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        Effect.provideService(JevPositionStore, {
          read: () => Effect.succeed(fx.makePortfolio(partialRecon, partialAtoms)),
        }),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(openExitResult).toEqual({
      _tag: 'Step',
      step: expect.objectContaining({
        _tag: 'Wait',
        waitReason: 'JEV_POSITION_HELD',
      }),
    })
  })

  test('Failure 4A: OCO partial take-profit fill enforces canReconcileExit lag protection and arms exact residual', async () => {
    const entryAtoms = 100n * quantityScale
    const filledProfitAtoms = 40n * quantityScale
    const residualAtoms = 60n * quantityScale
    const fx = await buildJevV7OcoFixture({
      symbol: 'NFLX',
      short: false,
      totalShares: 100,
      partialShares: entryAtoms,
    })
    const terminalEntry: StoredIntent = {
      intent: { ...fx.entryIntent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Filled },
      decision: fx.entryDecision as never,
      stateVersion: 4,
      updatedAt: fx.baseAt,
    }
    const ocoIntent = fx.makeOcoIntent(entryAtoms, IntentState.Terminal, 'nflx-oco-partial-tp', '8'.repeat(64))
    const terminalOco: StoredIntent = {
      intent: { ...ocoIntent, terminalOutcome: TerminalOutcome.Canceled },
      decision: { ...fx.entryDecision, intentId: ocoIntent.intentId, expiresAt: fx.baseAt } as never,
      stateVersion: 4,
      updatedAt: fx.baseAt,
    }
    const partialProfitParent: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId: fx.accountId,
      brokerOrderId: 'oco-tp-parent',
      clientOrderId: ocoIntent.clientOrderId,
      intentId: ocoIntent.intentId,
      symbol: 'NFLX',
      side: OrderSide.Sell,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: entryAtoms.toString(),
      filledQuantityAtoms: filledProfitAtoms.toString(),
      limitPriceMicros: fx.plan.levels.profitLimitPriceMicros,
      status: OrderStatus.Canceled,
      observedAt: fx.baseAt,
    }
    const canceledSiblingStop: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId: fx.accountId,
      brokerOrderId: 'oco-sl-child',
      clientOrderId: `${ocoIntent.clientOrderId}-sl`,
      intentId: ocoIntent.intentId,
      parentBrokerOrderId: partialProfitParent.brokerOrderId,
      symbol: 'NFLX',
      side: OrderSide.Sell,
      orderType: OrderType.StopLimit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: entryAtoms.toString(),
      filledQuantityAtoms: '0',
      stopPriceMicros: fx.plan.levels.stopPriceMicros,
      limitPriceMicros: fx.plan.levels.stopLimitPriceMicros,
      status: OrderStatus.Canceled,
      observedAt: fx.baseAt,
    }

    // Pure predicate check
    expect(isPartialTarget(partialProfitParent)).toBe(false)
    expect(isPartialTarget(partialProfitParent, true)).toBe(true)

    // Position still lags at 100 shares (not yet 60): must WAIT, never arm 100-share duplicate OCO!
    const laggingRecon = fx.makeRecon(
      fx.baseAt,
      [fx.makePosition(fx.baseAt, entryAtoms)],
      [fx.makeEntryOrder(fx.baseAt, OrderStatus.Filled, entryAtoms), partialProfitParent, canceledSiblingStop],
    )
    let committedOnLag = false
    const lagResult = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(fx.baseAt))
        return yield* advancePositionProtection({
          input: {
            accountId: fx.accountId,
            authorityGenerationHash: fx.generationHash,
            reconciliationIntervalMs: 30_000,
            reconciliationPassTimeoutMs: 30_000,
            strategy: fixtureRuntime,
            intradayMarketData: fx.makeMarketData(fx.entryMid - 0.01, fx.entryMid + 0.01),
          },
          cycle: fx.cycle,
          document: fx.document,
          protocol: fx.native.protocol,
          policy: fx.policy,
          reconciliation: laggingRecon,
          capability: { _tag: 'Mutation', executionProgram: { cancelProtectionOrder: unexpected } as never },
          closeDue: false,
          closeExpiresAt: fx.cycle.window.executionCloseAt,
        })
      }).pipe(
        withFixtureIntentStore({
          read: () => Effect.succeed(Option.some(terminalEntry)),
          protectionForCycle: () => Effect.succeed([terminalEntry, terminalOco]),
          commitClosing: () =>
            Effect.sync(() => {
              committedOnLag = true
              return undefined as never
            }),
        }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        Effect.provideService(JevPositionStore, {
          read: () => Effect.succeed(fx.makePortfolio(laggingRecon, entryAtoms)),
        }),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(committedOnLag).toBe(false)
    expect(lagResult).toEqual({
      _tag: 'Step',
      step: {
        _tag: 'Wait',
        observedAt: fx.baseAt,
        waitReason: 'PROTECTION_AWAITING_RECONCILIATION',
      },
    })

    // Once position updates to exact 60-share residual, arms exact 60-share OCO.
    const settledRecon = fx.makeRecon(
      fx.baseAt,
      [fx.makePosition(fx.baseAt, residualAtoms)],
      [fx.makeEntryOrder(fx.baseAt, OrderStatus.Filled, entryAtoms), partialProfitParent, canceledSiblingStop],
    )
    let committedResidual: Intent | undefined
    const settledResult = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(fx.baseAt))
        return yield* advancePositionProtection({
          input: {
            accountId: fx.accountId,
            authorityGenerationHash: fx.generationHash,
            reconciliationIntervalMs: 30_000,
            reconciliationPassTimeoutMs: 30_000,
            strategy: fixtureRuntime,
            intradayMarketData: fx.makeMarketData(fx.entryMid - 0.01, fx.entryMid + 0.01),
          },
          cycle: fx.cycle,
          document: fx.document,
          protocol: fx.native.protocol,
          policy: fx.policy,
          reconciliation: settledRecon,
          capability: { _tag: 'Mutation', executionProgram: { cancelProtectionOrder: unexpected } as never },
          closeDue: false,
          closeExpiresAt: fx.cycle.window.executionCloseAt,
        })
      }).pipe(
        withFixtureIntentStore({
          read: () => Effect.succeed(Option.some(terminalEntry)),
          protectionForCycle: () => Effect.succeed([terminalEntry, terminalOco]),
          commitClosing: (planned, risk) =>
            Effect.sync(() => {
              committedResidual = planned
              return {
                record: {
                  intent: { ...planned, state: IntentState.Approved, riskDecisionId: risk.decisionId },
                  decision: risk,
                  stateVersion: 1,
                  updatedAt: fx.baseAt,
                },
                deduplicated: false,
              }
            }),
        }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        Effect.provideService(JevPositionStore, {
          read: () => Effect.succeed(fx.makePortfolio(settledRecon, entryAtoms, filledProfitAtoms)),
        }),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(committedResidual?.quantityAtoms).toBe(residualAtoms.toString())
    expect(settledResult._tag).toBe('Step')
  })

  test('Failure 4B: resumeResidualClose recovers interrupted close intent after OCO partial take-profit fill', async () => {
    const raw = await nativeAlphaDecisionFixture({ accountId: 'prot-rec-oco-residual-acct' })
    const cycle = {
      ...raw.cycle,
      bindings: {
        ...raw.cycle.bindings,
        decisionHash: raw.document.contentHash,
        snapshotId: raw.document.bindings.snapshotId,
      },
    }
    const allPrepared = await Effect.runPromise(
      readPreparedExecutionIntents(raw.document).pipe(
        withFixtureIntentStore({ read: () => Effect.succeed(Option.none()) }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
      ),
    )
    const entryA = allPrepared.find((item) => isBracketProtection(item.intent.protection))!
    const t1 = utcInstantFromEpochMillis(Date.parse(cycle.window.executionCloseAt) - 60_000)
    const shortA = entryA.intent.side === OrderSide.Sell
    const exitSideA = shortA ? OrderSide.Buy : OrderSide.Sell
    const totalA = BigInt(entryA.intent.quantityAtoms)
    const filledProfitA = quantityScale
    const residualA = totalA - filledProfitA
    const protA = entryA.intent.protection!
    if (!isBracketProtection(protA)) throw new Error('Expected bracket protection')

    const ocoIntent: Intent = {
      ...entryA.intent,
      intentId: '4'.repeat(64),
      clientOrderId: 'oco-parent-intent',
      side: exitSideA,
      orderType: OrderType.Limit,
      limitPriceMicros: protA.profitLimitPriceMicros,
      notionalLimitMicros: ((totalA * BigInt(protA.profitLimitPriceMicros)) / quantityScale).toString(),
      state: IntentState.Terminal,
      terminalOutcome: TerminalOutcome.Canceled,
      protection: {
        _tag: shortA ? 'EquityShortOco' : 'Oco',
        stopPriceMicros: protA.stopPriceMicros,
        stopLimitPriceMicros: protA.stopLimitPriceMicros,
        profitLimitPriceMicros: protA.profitLimitPriceMicros,
        entryDecisionHash: raw.document.contentHash,
      },
    }
    const partialOcoParent: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId: cycle.identity.accountId,
      brokerOrderId: 'oco-tp-residual-parent',
      clientOrderId: ocoIntent.clientOrderId,
      intentId: ocoIntent.intentId,
      symbol: ocoIntent.symbol,
      side: exitSideA,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: totalA.toString(),
      filledQuantityAtoms: filledProfitA.toString(),
      limitPriceMicros: protA.profitLimitPriceMicros,
      status: OrderStatus.Canceled,
      observedAt: t1,
    }
    const canceledOcoStop: Order = {
      ...partialOcoParent,
      brokerOrderId: 'oco-sl-residual-child',
      clientOrderId: `${ocoIntent.clientOrderId}-sl`,
      parentBrokerOrderId: partialOcoParent.brokerOrderId,
      orderType: OrderType.StopLimit,
      filledQuantityAtoms: '0',
      stopPriceMicros: protA.stopPriceMicros,
      limitPriceMicros: protA.stopLimitPriceMicros,
    }
    const authority = raw.reconciliation.riskContext.authority!
    const plannedClose = await Effect.runPromise(
      planExecutionIntent(
        {
          schemaVersion: intentPlanSchemaVersion,
          strategyName: cycle.identity.strategyName,
          cycleId: cycle.identity.cycleId,
          decisionHash: raw.document.bindings.strategyDecisionHash,
          policyHash: raw.document.bindings.policyHash,
          accountId: cycle.identity.accountId,
          symbol: ocoIntent.symbol,
          side: exitSideA,
          orderType: OrderType.Limit,
          timeInForce: TimeInForce.Day,
          quantityAtoms: residualA.toString(),
          limitPriceMicros: entryA.intent.limitPriceMicros,
          notionalLimitMicros: ((residualA * BigInt(entryA.intent.limitPriceMicros)) / quantityScale).toString(),
          ...(raw.document.replanGenerationHash === undefined
            ? {}
            : { replanGenerationHash: raw.document.replanGenerationHash }),
          createdAt: t1,
        },
        { authority },
      ),
    )
    const closeIntent: Intent = {
      ...plannedClose,
      state: IntentState.Unknown,
      riskDecisionId: entryA.riskBinding.evaluation.decision.decisionId,
    }
    const { protection: _p, ...riskBindingNoProt } = entryA.riskBinding
    const { refreshedReconciliation: _drop, ...plannerInputBase } = raw.document.plannerInput!
    const plannedTargetPlan = raw.document.targetPlan
    if (plannedTargetPlan.status !== TargetPlanStatus.Planned) throw new Error('Expected Planned')
    const closeDoc: ExecutionDecisionDocument = {
      ...raw.document,
      createdAt: t1,
      submissionCutoffAt: cycle.window.executionCloseAt,
      expiresAt: cycle.window.executionCloseAt,
      orderedIntentIds: [closeIntent.intentId],
      targetPlan: {
        ...plannedTargetPlan,
        targets: [
          {
            ...entryA.target,
            symbol: closeIntent.symbol,
            currentQuantityAtoms: (shortA ? -residualA : residualA).toString(),
            targetQuantityAtoms: '0',
          },
        ],
        intentTargets: [
          {
            ...entryA.targetIntent,
            symbol: closeIntent.symbol,
            side: closeIntent.side,
            orderType: closeIntent.orderType,
            timeInForce: closeIntent.timeInForce,
            quantityAtoms: closeIntent.quantityAtoms,
          },
        ],
      },
      deltaRisk: [
        {
          ...riskBindingNoProt,
          limitPriceMicros: closeIntent.limitPriceMicros,
          notionalLimitMicros: closeIntent.notionalLimitMicros,
          evaluation: {
            ...entryA.riskBinding.evaluation,
            decision: { ...entryA.riskBinding.evaluation.decision, intentId: closeIntent.intentId, expiresAt: t1 },
          },
        },
      ],
      plannerInput: {
        ...plannerInputBase,
        brokerState: {
          ...raw.reconciliation.brokerState,
          orders: [partialOcoParent, canceledOcoStop],
        },
      },
    }
    const closure = Result.getOrThrow(
      makeExecutionCycleClosure({
        schemaVersion: legacyCycleClosureSchemaVersion,
        cycleId: cycle.identity.cycleId,
        entryDecisionHash: raw.document.contentHash,
        document: closeDoc,
        createdAt: t1,
        expiresAt: cycle.window.executionCloseAt,
      }),
    )
    const unknownSubmit = submitUnknownEvent(closeIntent, utcInstantFromEpochMillis(Date.parse(t1) - 10_000), 5_000)
    const signedPos = shortA ? -residualA : residualA
    const pos: Position = {
      schemaVersion: 'bayn.position.v2',
      accountId: cycle.identity.accountId,
      symbol: closeIntent.symbol,
      quantityAtoms: signedPos.toString(),
      averageEntryPriceMicros: entryA.intent.limitPriceMicros,
      costBasisMicros: ((signedPos * BigInt(entryA.intent.limitPriceMicros)) / quantityScale).toString(),
      marketPriceMicros: entryA.intent.limitPriceMicros,
      marketValueMicros: ((signedPos * BigInt(entryA.intent.limitPriceMicros)) / quantityScale).toString(),
      unrealizedPnlMicros: '0',
      observedAt: t1,
    }
    const account = { ...raw.reconciliation.brokerState.account, observedAt: t1 }
    const orders = [partialOcoParent, canceledOcoStop].toSorted((l, r) =>
      l.brokerOrderId.localeCompare(r.brokerOrderId),
    )
    const stateHash = Result.getOrThrow(
      reconciledStateHash({
        account,
        positions: [pos],
        positionsObservedAt: t1,
        orders,
        ordersObservedAt: t1,
        accountingHash: raw.reconciliation.brokerState.accountingHash,
      }),
    )
    const mutationDiscrepancy = {
      discrepancyId: '1'.repeat(64),
      kind: DiscrepancyKind.Mutation,
      identity: closeIntent.intentId,
      expected: 'settled',
      observed: 'unknown',
      evidenceHash: 'e'.repeat(64),
      firstObservedAt: t1,
      lastObservedAt: t1,
    }
    const recon: ReconciliationPassResult = {
      ...raw.reconciliation,
      brokerState: {
        ...raw.reconciliation.brokerState,
        account,
        positions: [pos],
        orders,
        positionsObservedAt: t1,
        ordersObservedAt: t1,
        unknownOrderCount: 0,
        reconciliation: {
          ...raw.reconciliation.brokerState.reconciliation,
          expectedHash: stateHash,
          observedHash: 'f'.repeat(64),
          reconciledAt: t1,
          status: ReconciliationStatus.Discrepancy,
          discrepancies: [mutationDiscrepancy],
        },
      },
      report: {
        ...raw.reconciliation.report,
        reconciliation: {
          ...raw.reconciliation.report.reconciliation,
          expectedHash: stateHash,
          observedHash: 'f'.repeat(64),
          reconciledAt: t1,
          status: ReconciliationStatus.Discrepancy,
          discrepancies: [mutationDiscrepancy],
        },
        metrics: { ...raw.reconciliation.report.metrics, accountingExact: true },
      },
      riskContext: {
        ...raw.reconciliation.riskContext,
        unknownMutationCount: 1,
      },
    }
    const terminalEntryRecord: StoredIntent = {
      intent: { ...entryA.intent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Filled },
      decision: entryA.riskBinding.evaluation.decision as never,
      stateVersion: 4,
      updatedAt: t1,
    }
    const ocoRecord: StoredIntent = { intent: ocoIntent, stateVersion: 4, updatedAt: t1 }
    const closeRecord: StoredIntent = {
      intent: closeIntent,
      decision: closeDoc.deltaRisk[0]!.evaluation.decision as never,
      stateVersion: 2,
      updatedAt: t1,
    }
    const byId = new Map<string, StoredIntent>([
      [terminalEntryRecord.intent.intentId, terminalEntryRecord],
      [ocoRecord.intent.intentId, ocoRecord],
      [closeRecord.intent.intentId, closeRecord],
    ])
    const res = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(t1))
        return yield* advancePositionProtection({
          input: {
            accountId: cycle.identity.accountId,
            authorityGenerationHash: raw.document.bindings.authorityGenerationHash,
            reconciliationIntervalMs: 30_000,
            reconciliationPassTimeoutMs: 30_000,
            strategy: fixtureRuntime,
          },
          cycle,
          document: {
            ...raw.document,
            orderedIntentIds: [entryA.intent.intentId],
            targetPlan: {
              ...plannedTargetPlan,
              targets: [entryA.target],
              intentTargets: [entryA.targetIntent],
            },
            deltaRisk: [entryA.riskBinding],
          },
          protocol: raw.document.strategyDecision as never,
          policy: raw.riskPolicy,
          reconciliation: recon,
          capability: { _tag: 'Mutation', executionProgram: { cancelProtectionOrder: unexpected } as never },
          closeDue: true,
          closeExpiresAt: cycle.window.executionCloseAt,
          committedClosure: Effect.succeed(closure),
        })
      }).pipe(
        withFixtureIntentStore({
          read: (id) => Effect.succeed(Option.fromUndefinedOr(byId.get(id))),
          protectionForCycle: () => Effect.succeed([terminalEntryRecord, ocoRecord]),
        }),
        withFixtureMutationStore({
          latest: (id, op) =>
            Effect.succeed(id === closeIntent.intentId && op === MutationOperation.Submit ? unknownSubmit : undefined),
        }),
        Effect.provideService(JevPositionStore, { read: unexpected }),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(res).toEqual({
      _tag: 'Step',
      step: {
        _tag: 'Execute',
        action: 'RECOVER_SUBMIT',
        intentId: closeIntent.intentId,
        observedAt: t1,
      },
    })
  })

  test('Failure 4C: raw OCO PendingCancel / Held parent waits cleanly when held and cancels when closeDue', async () => {
    const qty = 60n * quantityScale
    const fx = await buildJevV7OcoFixture({
      symbol: 'NFLX',
      short: false,
      totalShares: 100,
      partialShares: qty,
    })
    const terminalEntry: StoredIntent = {
      intent: { ...fx.entryIntent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Canceled },
      decision: fx.entryDecision as never,
      stateVersion: 4,
      updatedAt: fx.baseAt,
    }
    const ocoIntent = fx.makeOcoIntent(qty, IntentState.Acknowledged, 'nflx-raw-oco-state', '3'.repeat(64))
    const ocoRecord: StoredIntent = { intent: ocoIntent, stateVersion: 2, updatedAt: fx.baseAt }
    const openProfit: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId: fx.accountId,
      brokerOrderId: 'raw-oco-tp',
      clientOrderId: ocoIntent.clientOrderId,
      intentId: ocoIntent.intentId,
      symbol: 'NFLX',
      side: OrderSide.Sell,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: qty.toString(),
      filledQuantityAtoms: '0',
      limitPriceMicros: fx.plan.levels.profitLimitPriceMicros,
      status: OrderStatus.Pending,
      observedAt: fx.baseAt,
    }
    const openStop: Order = {
      ...openProfit,
      brokerOrderId: 'raw-oco-sl',
      clientOrderId: `${ocoIntent.clientOrderId}-sl`,
      parentBrokerOrderId: openProfit.brokerOrderId,
      orderType: OrderType.StopLimit,
      stopPriceMicros: fx.plan.levels.stopPriceMicros,
      limitPriceMicros: fx.plan.levels.stopLimitPriceMicros,
    }
    const makeRawOco = (parentStatus: BrokerOrderStatus): BrokerOrder => ({
      accountId: fx.accountId,
      assetId: '30000000-0000-4000-8000-000000000001',
      brokerOrderId: openProfit.brokerOrderId,
      clientOrderId: openProfit.clientOrderId,
      symbol: 'NFLX',
      assetClass: AssetClass.UsEquity,
      side: BrokerOrderSide.Sell,
      orderType: BrokerOrderType.Limit,
      orderClass: OrderClass.OneCancelsOther,
      timeInForce: BrokerTimeInForce.Day,
      quantityAtoms: qty.toString(),
      filledQuantityAtoms: '0',
      limitPriceMicros: fx.plan.levels.profitLimitPriceMicros,
      status: parentStatus,
      extendedHours: false,
      createdAt: fx.baseAt,
      updatedAt: fx.baseAt,
      observedAt: fx.baseAt,
      legs: [
        {
          accountId: fx.accountId,
          assetId: '30000000-0000-4000-8000-000000000001',
          brokerOrderId: openStop.brokerOrderId,
          clientOrderId: openStop.clientOrderId,
          parentBrokerOrderId: openProfit.brokerOrderId,
          symbol: 'NFLX',
          assetClass: AssetClass.UsEquity,
          side: BrokerOrderSide.Sell,
          orderType: BrokerOrderType.StopLimit,
          orderClass: OrderClass.Simple,
          timeInForce: BrokerTimeInForce.Day,
          quantityAtoms: qty.toString(),
          filledQuantityAtoms: '0',
          stopPriceMicros: fx.plan.levels.stopPriceMicros,
          limitPriceMicros: fx.plan.levels.stopLimitPriceMicros,
          status: BrokerOrderStatus.Held,
          extendedHours: false,
          createdAt: fx.baseAt,
          updatedAt: fx.baseAt,
          observedAt: fx.baseAt,
        },
      ],
    })

    // Pure classifier checks for raw OCO parent statuses (stop leg is legitimately Held on active OCO).
    expect(classifyOcoRawLegState({ open: [openProfit, openStop], rawParent: makeRawOco(BrokerOrderStatus.New) })).toBe(
      'Working',
    )
    expect(
      classifyOcoRawLegState({ open: [openProfit, openStop], rawParent: makeRawOco(BrokerOrderStatus.PendingCancel) }),
    ).toBe('PendingCancel')
    expect(
      classifyOcoRawLegState({ open: [openProfit, openStop], rawParent: makeRawOco(BrokerOrderStatus.Held) }),
    ).toBe('Held')

    const makeOcoRecon = (rawParent: BrokerOrder) =>
      fx.makeRecon(
        fx.baseAt,
        [fx.makePosition(fx.baseAt, qty)],
        [fx.makeEntryOrder(fx.baseAt, OrderStatus.Canceled, qty), openProfit, openStop],
        [
          {
            intentId: ocoIntent.intentId,
            symbol: 'NFLX',
            quantityAtoms: qty.toString(),
            protection: ocoIntent.protection!,
            parent: {
              value: rawParent,
              evidence: {
                requestId: 'raw-oco-req',
                status: 200,
                contentHash: Result.getOrThrow(canonicalHashV1Result(rawParent)),
                observedAt: fx.baseAt,
              },
            },
          },
        ],
      )

    const cancelCalls: string[] = []
    const run = (rawStatus: BrokerOrderStatus, closeDue: boolean) => {
      const recon = makeOcoRecon(makeRawOco(rawStatus))
      return Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(fx.baseAt))
          return yield* advancePositionProtection({
            input: {
              accountId: fx.accountId,
              authorityGenerationHash: fx.generationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy: fixtureRuntime,
              intradayMarketData: fx.makeMarketData(fx.entryMid - 0.01, fx.entryMid + 0.01),
            },
            cycle: fx.cycle,
            document: fx.document,
            protocol: fx.native.protocol,
            policy: fx.policy,
            reconciliation: recon,
            capability: {
              _tag: 'Mutation',
              executionProgram: {
                cancelProtectionOrder: (intentId: string, brokerOrderId: string) =>
                  Effect.sync(() => {
                    cancelCalls.push(`${intentId}:${brokerOrderId}`)
                    return { _tag: 'Accepted' as const, phase: 'Fresh' as const, receipt: {} as never }
                  }),
              } as never,
            },
            closeDue,
            closeExpiresAt: fx.cycle.window.executionCloseAt,
          })
        }).pipe(
          withFixtureIntentStore({
            read: () => Effect.succeed(Option.some(terminalEntry)),
            protectionForCycle: () => Effect.succeed([terminalEntry, ocoRecord]),
          }),
          withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
          Effect.provideService(JevPositionStore, {
            read: () =>
              Effect.succeed(
                fx.makePortfolio(
                  fx.makeRecon(
                    fx.baseAt,
                    [fx.makePosition(fx.baseAt, qty)],
                    [fx.makeEntryOrder(fx.baseAt, OrderStatus.Canceled, qty)],
                  ),
                  qty,
                ),
              ),
          }),
          Effect.provide(TestClock.layer()),
        ),
      )
    }

    expect(await run(BrokerOrderStatus.PendingCancel, false)).toEqual({
      _tag: 'Step',
      step: {
        _tag: 'Wait',
        observedAt: fx.baseAt,
        waitReason: 'PROTECTION_CANCEL_PENDING',
      },
    })
    expect(await run(BrokerOrderStatus.Held, false)).toEqual({
      _tag: 'Step',
      step: {
        _tag: 'Wait',
        observedAt: fx.baseAt,
        waitReason: 'PROTECTION_AWAITING_RECONCILIATION',
      },
    })
    const closeDuePendingCancel = await run(BrokerOrderStatus.PendingCancel, true)
    expect(closeDuePendingCancel._tag).toBe('PostMutationReconciliation')
    expect(cancelCalls).toEqual([`${ocoIntent.intentId}:${openProfit.brokerOrderId}`])
  })

  test('OCO partial-fill lifecycle: rearm -> hold -> closeDue cancel (long/short/chained/stop) -> Ready', async () => {
    const runLifecycle = async (params: { readonly symbol: 'NFLX' | 'INTC'; readonly short: boolean }) => {
      const entryAtoms = 100n * quantityScale
      const filledProfitAtoms = 40n * quantityScale
      const residualAtoms = 60n * quantityScale
      const fx = await buildJevV7OcoFixture({
        symbol: params.symbol,
        short: params.short,
        totalShares: 100,
        partialShares: entryAtoms,
      })
      const t1 = fx.baseAt
      const t2 = utcInstantFromEpochMillis(Date.parse(t1) + 10_000)
      const t3 = utcInstantFromEpochMillis(Date.parse(t2) + 10_000)
      const exitSide = params.short ? OrderSide.Buy : OrderSide.Sell
      const brokerExitSide = params.short ? BrokerOrderSide.Buy : BrokerOrderSide.Sell
      const terminalEntry: StoredIntent = {
        intent: { ...fx.entryIntent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Filled },
        decision: fx.entryDecision as never,
        stateVersion: 4,
        updatedAt: t1,
      }
      const oco1Intent = fx.makeOcoIntent(
        entryAtoms,
        IntentState.Terminal,
        `${params.symbol.toLowerCase()}-oco-life-1`,
        '5'.repeat(64),
        t1,
      )
      const oco1Record: StoredIntent = {
        intent: { ...oco1Intent, terminalOutcome: TerminalOutcome.Canceled },
        decision: { ...fx.entryDecision, intentId: oco1Intent.intentId, expiresAt: t1 } as never,
        stateVersion: 4,
        updatedAt: t1,
      }
      const oco2Intent = fx.makeOcoIntent(
        residualAtoms,
        IntentState.Acknowledged,
        `${params.symbol.toLowerCase()}-oco-life-2`,
        '6'.repeat(64),
        t2,
      )
      const oco2Record: StoredIntent = {
        intent: oco2Intent,
        decision: { ...fx.entryDecision, intentId: oco2Intent.intentId, expiresAt: t3 } as never,
        stateVersion: 2,
        updatedAt: t2,
      }
      const oco1Profit: Order = {
        schemaVersion: 'bayn.order.v3',
        accountId: fx.accountId,
        brokerOrderId: `${params.symbol.toLowerCase()}-oco1-tp`,
        clientOrderId: oco1Intent.clientOrderId,
        intentId: oco1Intent.intentId,
        symbol: params.symbol,
        side: exitSide,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: entryAtoms.toString(),
        filledQuantityAtoms: filledProfitAtoms.toString(),
        limitPriceMicros: fx.plan.levels.profitLimitPriceMicros,
        status: OrderStatus.Canceled,
        observedAt: t2,
      }
      const oco1Stop: Order = {
        schemaVersion: 'bayn.order.v3',
        accountId: fx.accountId,
        brokerOrderId: `${params.symbol.toLowerCase()}-oco1-sl`,
        clientOrderId: `${oco1Intent.clientOrderId}-sl`,
        intentId: oco1Intent.intentId,
        parentBrokerOrderId: oco1Profit.brokerOrderId,
        symbol: params.symbol,
        side: exitSide,
        orderType: OrderType.StopLimit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: entryAtoms.toString(),
        filledQuantityAtoms: '0',
        stopPriceMicros: fx.plan.levels.stopPriceMicros,
        limitPriceMicros: fx.plan.levels.stopLimitPriceMicros,
        status: OrderStatus.Canceled,
        observedAt: t2,
      }
      const oco2Profit: Order = {
        schemaVersion: 'bayn.order.v3',
        accountId: fx.accountId,
        brokerOrderId: `${params.symbol.toLowerCase()}-oco2-tp`,
        clientOrderId: oco2Intent.clientOrderId,
        intentId: oco2Intent.intentId,
        symbol: params.symbol,
        side: exitSide,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: residualAtoms.toString(),
        filledQuantityAtoms: '0',
        limitPriceMicros: fx.plan.levels.profitLimitPriceMicros,
        status: OrderStatus.New,
        observedAt: t2,
      }
      const oco2Stop: Order = {
        schemaVersion: 'bayn.order.v3',
        accountId: fx.accountId,
        brokerOrderId: `${params.symbol.toLowerCase()}-oco2-sl`,
        clientOrderId: `${oco2Intent.clientOrderId}-sl`,
        intentId: oco2Intent.intentId,
        parentBrokerOrderId: oco2Profit.brokerOrderId,
        symbol: params.symbol,
        side: exitSide,
        orderType: OrderType.StopLimit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: residualAtoms.toString(),
        filledQuantityAtoms: '0',
        stopPriceMicros: fx.plan.levels.stopPriceMicros,
        limitPriceMicros: fx.plan.levels.stopLimitPriceMicros,
        status: OrderStatus.Pending,
        observedAt: t2,
      }
      const rawOco2: BrokerOrder = {
        accountId: fx.accountId,
        assetId: '30000000-0000-4000-8000-000000000002',
        brokerOrderId: oco2Profit.brokerOrderId,
        clientOrderId: oco2Profit.clientOrderId,
        symbol: params.symbol,
        assetClass: AssetClass.UsEquity,
        side: brokerExitSide,
        orderType: BrokerOrderType.Limit,
        orderClass: OrderClass.OneCancelsOther,
        timeInForce: BrokerTimeInForce.Day,
        quantityAtoms: residualAtoms.toString(),
        filledQuantityAtoms: '0',
        limitPriceMicros: fx.plan.levels.profitLimitPriceMicros,
        status: BrokerOrderStatus.New,
        extendedHours: false,
        createdAt: t2,
        updatedAt: t2,
        observedAt: t2,
        legs: [
          {
            accountId: fx.accountId,
            assetId: '30000000-0000-4000-8000-000000000002',
            brokerOrderId: oco2Stop.brokerOrderId,
            clientOrderId: oco2Stop.clientOrderId,
            parentBrokerOrderId: oco2Profit.brokerOrderId,
            symbol: params.symbol,
            assetClass: AssetClass.UsEquity,
            side: brokerExitSide,
            orderType: BrokerOrderType.StopLimit,
            orderClass: OrderClass.Simple,
            timeInForce: BrokerTimeInForce.Day,
            quantityAtoms: residualAtoms.toString(),
            filledQuantityAtoms: '0',
            stopPriceMicros: fx.plan.levels.stopPriceMicros,
            limitPriceMicros: fx.plan.levels.stopLimitPriceMicros,
            status: BrokerOrderStatus.Held,
            extendedHours: false,
            createdAt: t2,
            updatedAt: t2,
            observedAt: t2,
          },
        ],
      }
      const makeOco2Group = (rawParent: BrokerOrder) => [
        {
          intentId: oco2Intent.intentId,
          symbol: params.symbol,
          quantityAtoms: residualAtoms.toString(),
          protection: oco2Intent.protection!,
          parent: {
            value: rawParent,
            evidence: {
              requestId: 'raw-oco2-req',
              status: 200,
              contentHash: Result.getOrThrow(canonicalHashV1Result(rawParent)),
              observedAt: rawParent.observedAt,
            },
          },
        },
      ]
      const cancelCalls: string[] = []
      const runObs = (opts: {
        readonly at: string
        readonly recon: ReconciliationPassResult
        readonly protective: readonly StoredIntent[]
        readonly closeDue: boolean
      }) =>
        Effect.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(Date.parse(opts.at))
            return yield* advancePositionProtection({
              input: {
                accountId: fx.accountId,
                authorityGenerationHash: fx.generationHash,
                reconciliationIntervalMs: 30_000,
                reconciliationPassTimeoutMs: 30_000,
                strategy: fixtureRuntime,
                intradayMarketData: fx.makeMarketData(fx.entryMid - 0.01, fx.entryMid + 0.01),
              },
              cycle: fx.cycle,
              document: fx.document,
              protocol: fx.native.protocol,
              policy: fx.policy,
              reconciliation: opts.recon,
              capability: {
                _tag: 'Mutation',
                executionProgram: {
                  cancelProtectionOrder: (intentId: string, brokerOrderId: string) =>
                    Effect.sync(() => {
                      cancelCalls.push(`${intentId}:${brokerOrderId}`)
                      return { _tag: 'Accepted' as const, phase: 'Fresh' as const, receipt: {} as never }
                    }),
                } as never,
              },
              closeDue: opts.closeDue,
              closeExpiresAt: fx.cycle.window.executionCloseAt,
            })
          }).pipe(
            withFixtureIntentStore({
              read: () => Effect.succeed(Option.some(terminalEntry)),
              protectionForCycle: () => Effect.succeed(opts.protective),
              commitClosing: () => Effect.die('must not commit duplicate protection while oco2 is active'),
            }),
            withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
            Effect.provideService(JevPositionStore, {
              read: () =>
                Effect.succeed(
                  fx.makePortfolio(
                    fx.makeRecon(
                      opts.at,
                      [fx.makePosition(opts.at, residualAtoms)],
                      [fx.makeEntryOrder(opts.at, OrderStatus.Filled, entryAtoms), oco1Profit, oco1Stop],
                    ),
                    entryAtoms,
                    filledProfitAtoms,
                  ),
                ),
            }),
            Effect.provide(TestClock.layer()),
          ),
        )

      const armedRecon = fx.makeRecon(
        t2,
        [fx.makePosition(t2, residualAtoms)],
        [fx.makeEntryOrder(t2, OrderStatus.Filled, entryAtoms), oco1Profit, oco1Stop, oco2Profit, oco2Stop],
        makeOco2Group(rawOco2),
      )
      // 1. Post-rearm hold (closeDue: false) must report JEV_POSITION_HELD, not deadlock.
      expect(
        await runObs({
          at: t2,
          recon: armedRecon,
          protective: [terminalEntry, oco1Record, oco2Record],
          closeDue: false,
        }),
      ).toEqual({
        _tag: 'Step',
        step: expect.objectContaining({ _tag: 'Wait', observedAt: t2, waitReason: 'JEV_POSITION_HELD' }),
      })
      expect(cancelCalls).toEqual([])

      // 2. Mandatory liquidation (closeDue: true) must cancel oco2 instead of deadlocking.
      const closeCancel = await runObs({
        at: t2,
        recon: armedRecon,
        protective: [terminalEntry, oco1Record, oco2Record],
        closeDue: true,
      })
      expect(closeCancel._tag).toBe('PostMutationReconciliation')
      expect(cancelCalls).toEqual([`${oco2Intent.intentId}:${oco2Profit.brokerOrderId}`])

      // 3. Post-cancel settlement (oco2 Terminal, both legs Canceled 0/60, exact inventory 60) returns Ready.
      const oco2Terminal: StoredIntent = {
        ...oco2Record,
        intent: { ...oco2Intent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Canceled },
        stateVersion: 4,
        updatedAt: t3,
      }
      const settledRecon = fx.makeRecon(
        t3,
        [fx.makePosition(t3, residualAtoms)],
        [
          fx.makeEntryOrder(t3, OrderStatus.Filled, entryAtoms),
          { ...oco1Profit, observedAt: t3 },
          { ...oco1Stop, observedAt: t3 },
          { ...oco2Profit, status: OrderStatus.Canceled, observedAt: t3 },
          { ...oco2Stop, status: OrderStatus.Canceled, observedAt: t3 },
        ],
      )
      expect(
        await runObs({
          at: t3,
          recon: settledRecon,
          protective: [terminalEntry, oco1Record, oco2Terminal],
          closeDue: true,
        }),
      ).toEqual({ _tag: 'Ready' })
    }

    await runLifecycle({ symbol: 'NFLX', short: false })
    await runLifecycle({ symbol: 'INTC', short: true })

    // Chained partial fills: 100 -> 60 -> 40 with exact 40-share oco3 active.
    {
      const qty100 = 100n * quantityScale
      const fill40 = 40n * quantityScale
      const qty60 = 60n * quantityScale
      const fill20 = 20n * quantityScale
      const qty40 = 40n * quantityScale
      const fx = await buildJevV7OcoFixture({ symbol: 'NFLX', short: false, totalShares: 100, partialShares: qty100 })
      const t1 = fx.baseAt
      const t2 = utcInstantFromEpochMillis(Date.parse(t1) + 5_000)
      const t3 = utcInstantFromEpochMillis(Date.parse(t2) + 5_000)
      const terminalEntry: StoredIntent = {
        intent: { ...fx.entryIntent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Filled },
        decision: fx.entryDecision as never,
        stateVersion: 4,
        updatedAt: t1,
      }
      const oco1 = fx.makeOcoIntent(qty100, IntentState.Terminal, 'nflx-chain-1', '1'.repeat(64), t1)
      const oco2 = fx.makeOcoIntent(qty60, IntentState.Terminal, 'nflx-chain-2', '2'.repeat(64), t2)
      const oco3 = fx.makeOcoIntent(qty40, IntentState.Acknowledged, 'nflx-chain-3', '3'.repeat(64), t3)
      const oco1Rec: StoredIntent = {
        intent: { ...oco1, terminalOutcome: TerminalOutcome.Canceled },
        decision: { ...fx.entryDecision, intentId: oco1.intentId, expiresAt: t1 } as never,
        stateVersion: 4,
        updatedAt: t1,
      }
      const oco2Rec: StoredIntent = {
        intent: { ...oco2, terminalOutcome: TerminalOutcome.Canceled },
        decision: { ...fx.entryDecision, intentId: oco2.intentId, expiresAt: t2 } as never,
        stateVersion: 4,
        updatedAt: t2,
      }
      const oco3Rec: StoredIntent = {
        intent: oco3,
        decision: { ...fx.entryDecision, intentId: oco3.intentId, expiresAt: t3 } as never,
        stateVersion: 2,
        updatedAt: t3,
      }
      const mkLimit = (intent: Intent, id: string, filled: bigint, status: OrderStatus, at: string): Order => ({
        schemaVersion: 'bayn.order.v3',
        accountId: fx.accountId,
        brokerOrderId: id,
        clientOrderId: intent.clientOrderId,
        intentId: intent.intentId,
        symbol: 'NFLX',
        side: OrderSide.Sell,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: intent.quantityAtoms,
        filledQuantityAtoms: filled.toString(),
        limitPriceMicros: fx.plan.levels.profitLimitPriceMicros,
        status,
        observedAt: at,
      })
      const mkStop = (intent: Intent, id: string, parentId: string, status: OrderStatus, at: string): Order => ({
        schemaVersion: 'bayn.order.v3',
        accountId: fx.accountId,
        brokerOrderId: id,
        clientOrderId: `${intent.clientOrderId}-sl`,
        intentId: intent.intentId,
        parentBrokerOrderId: parentId,
        symbol: 'NFLX',
        side: OrderSide.Sell,
        orderType: OrderType.StopLimit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: intent.quantityAtoms,
        filledQuantityAtoms: '0',
        stopPriceMicros: fx.plan.levels.stopPriceMicros,
        limitPriceMicros: fx.plan.levels.stopLimitPriceMicros,
        status,
        observedAt: at,
      })
      const chainOrders: Order[] = [
        fx.makeEntryOrder(t3, OrderStatus.Filled, qty100),
        mkLimit(oco1, 'ch1-tp', fill40, OrderStatus.Canceled, t3),
        mkStop(oco1, 'ch1-sl', 'ch1-tp', OrderStatus.Canceled, t3),
        mkLimit(oco2, 'ch2-tp', fill20, OrderStatus.Canceled, t3),
        mkStop(oco2, 'ch2-sl', 'ch2-tp', OrderStatus.Canceled, t3),
        mkLimit(oco3, 'ch3-tp', 0n, OrderStatus.New, t3),
        mkStop(oco3, 'ch3-sl', 'ch3-tp', OrderStatus.Pending, t3),
      ]
      const chainRecon = fx.makeRecon(t3, [fx.makePosition(t3, qty40)], chainOrders)
      const cancelCalls: string[] = []
      const runChain = (closeDue: boolean) =>
        Effect.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(Date.parse(t3))
            return yield* advancePositionProtection({
              input: {
                accountId: fx.accountId,
                authorityGenerationHash: fx.generationHash,
                reconciliationIntervalMs: 30_000,
                reconciliationPassTimeoutMs: 30_000,
                strategy: fixtureRuntime,
                intradayMarketData: fx.makeMarketData(fx.entryMid - 0.01, fx.entryMid + 0.01),
              },
              cycle: fx.cycle,
              document: fx.document,
              protocol: fx.native.protocol,
              policy: fx.policy,
              reconciliation: chainRecon,
              capability: {
                _tag: 'Mutation',
                executionProgram: {
                  cancelProtectionOrder: (intentId: string, brokerOrderId: string) =>
                    Effect.sync(() => {
                      cancelCalls.push(`${intentId}:${brokerOrderId}`)
                      return { _tag: 'Accepted' as const, phase: 'Fresh' as const, receipt: {} as never }
                    }),
                } as never,
              },
              closeDue,
              closeExpiresAt: fx.cycle.window.executionCloseAt,
            })
          }).pipe(
            withFixtureIntentStore({
              read: () => Effect.succeed(Option.some(terminalEntry)),
              protectionForCycle: () => Effect.succeed([terminalEntry, oco1Rec, oco2Rec, oco3Rec]),
              commitClosing: () => Effect.die('must not commit duplicate protection while oco3 is active'),
            }),
            withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
            Effect.provideService(JevPositionStore, {
              read: () =>
                Effect.succeed(
                  fx.makePortfolio(
                    fx.makeRecon(
                      t3,
                      [fx.makePosition(t3, qty40)],
                      [
                        fx.makeEntryOrder(t3, OrderStatus.Filled, qty100),
                        mkLimit(oco1, 'ch1-tp', fill40, OrderStatus.Canceled, t3),
                        mkStop(oco1, 'ch1-sl', 'ch1-tp', OrderStatus.Canceled, t3),
                        mkLimit(oco2, 'ch2-tp', fill20, OrderStatus.Canceled, t3),
                        mkStop(oco2, 'ch2-sl', 'ch2-tp', OrderStatus.Canceled, t3),
                      ],
                    ),
                    qty100,
                    fill40 + fill20,
                  ),
                ),
            }),
            Effect.provide(TestClock.layer()),
          ),
        )
      expect(await runChain(false)).toEqual({
        _tag: 'Step',
        step: expect.objectContaining({ _tag: 'Wait', observedAt: t3, waitReason: 'JEV_POSITION_HELD' }),
      })
      const chainClose = await runChain(true)
      expect(chainClose._tag).toBe('PostMutationReconciliation')
      expect(cancelCalls).toEqual([`${oco3.intentId}:ch3-tp`])
    }

    // Standalone StopLimit replacement after OCO partial fill cancels cleanly on closeDue: true.
    {
      const qty100 = 100n * quantityScale
      const fill40 = 40n * quantityScale
      const qty60 = 60n * quantityScale
      const fx = await buildJevV7OcoFixture({ symbol: 'NFLX', short: false, totalShares: 100, partialShares: qty100 })
      const t1 = fx.baseAt
      const t2 = utcInstantFromEpochMillis(Date.parse(t1) + 5_000)
      const terminalEntry: StoredIntent = {
        intent: { ...fx.entryIntent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Filled },
        decision: fx.entryDecision as never,
        stateVersion: 4,
        updatedAt: t1,
      }
      const oco1 = fx.makeOcoIntent(qty100, IntentState.Terminal, 'nflx-oco-to-stop-1', '7'.repeat(64), t1)
      const oco1Rec: StoredIntent = {
        intent: { ...oco1, terminalOutcome: TerminalOutcome.Canceled },
        decision: { ...fx.entryDecision, intentId: oco1.intentId, expiresAt: t1 } as never,
        stateVersion: 4,
        updatedAt: t1,
      }
      const { terminalOutcome: _dropOco1Outcome, ...oco1NoOutcome } = oco1
      const stop2: Intent = {
        ...oco1NoOutcome,
        intentId: '8'.repeat(64),
        clientOrderId: 'nflx-standalone-stop-2',
        orderType: OrderType.StopLimit,
        quantityAtoms: qty60.toString(),
        limitPriceMicros: fx.plan.levels.stopLimitPriceMicros,
        notionalLimitMicros: ((qty60 * BigInt(fx.plan.levels.stopLimitPriceMicros)) / quantityScale).toString(),
        state: IntentState.Acknowledged,
        createdAt: t2,
        protection: {
          _tag: 'StopLimit',
          stopPriceMicros: fx.plan.levels.stopPriceMicros,
          entryDecisionHash: fx.document.contentHash,
        },
      }
      const stop2Rec: StoredIntent = {
        intent: stop2,
        decision: { ...fx.entryDecision, intentId: stop2.intentId, expiresAt: t2 } as never,
        stateVersion: 2,
        updatedAt: t2,
      }
      const oco1Profit: Order = {
        schemaVersion: 'bayn.order.v3',
        accountId: fx.accountId,
        brokerOrderId: 'sts-oco1-tp',
        clientOrderId: oco1.clientOrderId,
        intentId: oco1.intentId,
        symbol: 'NFLX',
        side: OrderSide.Sell,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: qty100.toString(),
        filledQuantityAtoms: fill40.toString(),
        limitPriceMicros: fx.plan.levels.profitLimitPriceMicros,
        status: OrderStatus.Canceled,
        observedAt: t2,
      }
      const oco1Stop: Order = {
        schemaVersion: 'bayn.order.v3',
        accountId: fx.accountId,
        brokerOrderId: 'sts-oco1-sl',
        clientOrderId: `${oco1.clientOrderId}-sl`,
        intentId: oco1.intentId,
        parentBrokerOrderId: oco1Profit.brokerOrderId,
        symbol: 'NFLX',
        side: OrderSide.Sell,
        orderType: OrderType.StopLimit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: qty100.toString(),
        filledQuantityAtoms: '0',
        stopPriceMicros: fx.plan.levels.stopPriceMicros,
        limitPriceMicros: fx.plan.levels.stopLimitPriceMicros,
        status: OrderStatus.Canceled,
        observedAt: t2,
      }
      const stop2Order: Order = {
        schemaVersion: 'bayn.order.v3',
        accountId: fx.accountId,
        brokerOrderId: 'sts-stop2',
        clientOrderId: stop2.clientOrderId,
        intentId: stop2.intentId,
        symbol: 'NFLX',
        side: OrderSide.Sell,
        orderType: OrderType.StopLimit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: qty60.toString(),
        filledQuantityAtoms: '0',
        stopPriceMicros: fx.plan.levels.stopPriceMicros,
        limitPriceMicros: fx.plan.levels.stopLimitPriceMicros,
        status: OrderStatus.New,
        observedAt: t2,
      }
      const stopRecon = fx.makeRecon(
        t2,
        [fx.makePosition(t2, qty60)],
        [fx.makeEntryOrder(t2, OrderStatus.Filled, qty100), oco1Profit, oco1Stop, stop2Order],
      )
      const cancelCalls: string[] = []
      const res = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(t2))
          return yield* advancePositionProtection({
            input: {
              accountId: fx.accountId,
              authorityGenerationHash: fx.generationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy: fixtureRuntime,
              intradayMarketData: fx.makeMarketData(fx.entryMid - 0.01, fx.entryMid + 0.01),
            },
            cycle: fx.cycle,
            document: fx.document,
            protocol: fx.native.protocol,
            policy: fx.policy,
            reconciliation: stopRecon,
            capability: {
              _tag: 'Mutation',
              executionProgram: {
                cancelProtectionOrder: (intentId: string, brokerOrderId: string) =>
                  Effect.sync(() => {
                    cancelCalls.push(`${intentId}:${brokerOrderId}`)
                    return { _tag: 'Accepted' as const, phase: 'Fresh' as const, receipt: {} as never }
                  }),
              } as never,
            },
            closeDue: true,
            closeExpiresAt: fx.cycle.window.executionCloseAt,
          })
        }).pipe(
          withFixtureIntentStore({
            read: () => Effect.succeed(Option.some(terminalEntry)),
            protectionForCycle: () => Effect.succeed([terminalEntry, oco1Rec, stop2Rec]),
          }),
          withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
          Effect.provideService(JevPositionStore, { read: unexpected }),
          Effect.provide(TestClock.layer()),
        ),
      )
      expect(res._tag).toBe('PostMutationReconciliation')
      expect(cancelCalls).toEqual([`${stop2.intentId}:${stop2Order.brokerOrderId}`])
    }
  })

  test('OCO replacement protection bypasses unrelated committedClosure on closeDue and cancels newer OCO', async () => {
    const raw = await nativeAlphaDecisionFixture({ accountId: 'prot-rec-oco-closure-acct' })
    const cycle = {
      ...raw.cycle,
      bindings: {
        ...raw.cycle.bindings,
        decisionHash: raw.document.contentHash,
        snapshotId: raw.document.bindings.snapshotId,
      },
    }
    const allPrepared = await Effect.runPromise(
      readPreparedExecutionIntents(raw.document).pipe(
        withFixtureIntentStore({ read: () => Effect.succeed(Option.none()) }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
      ),
    )
    const entryA = allPrepared.find((item) => isBracketProtection(item.intent.protection))!
    const t1 = utcInstantFromEpochMillis(Date.parse(cycle.window.executionCloseAt) - 120_000)
    const t2 = utcInstantFromEpochMillis(Date.parse(t1) + 10_000)
    const shortA = entryA.intent.side === OrderSide.Sell
    const exitSideA = shortA ? OrderSide.Buy : OrderSide.Sell
    const totalA = BigInt(entryA.intent.quantityAtoms)
    const filledProfitA = quantityScale
    const residualA = totalA - filledProfitA
    const protA = entryA.intent.protection!
    if (!isBracketProtection(protA)) throw new Error('Expected bracket protection')

    const oco1: Intent = {
      ...entryA.intent,
      intentId: 'a'.repeat(64),
      clientOrderId: 'oco1-with-closure',
      side: exitSideA,
      orderType: OrderType.Limit,
      limitPriceMicros: protA.profitLimitPriceMicros,
      notionalLimitMicros: ((totalA * BigInt(protA.profitLimitPriceMicros)) / quantityScale).toString(),
      state: IntentState.Terminal,
      terminalOutcome: TerminalOutcome.Canceled,
      createdAt: t1,
      protection: {
        _tag: shortA ? 'EquityShortOco' : 'Oco',
        stopPriceMicros: protA.stopPriceMicros,
        stopLimitPriceMicros: protA.stopLimitPriceMicros,
        profitLimitPriceMicros: protA.profitLimitPriceMicros,
        entryDecisionHash: raw.document.contentHash,
      },
    }
    const { terminalOutcome: _dropClsOutcome, ...oco1NoOutcome } = oco1
    const oco2: Intent = {
      ...oco1NoOutcome,
      intentId: 'b'.repeat(64),
      clientOrderId: 'oco2-with-closure',
      quantityAtoms: residualA.toString(),
      notionalLimitMicros: ((residualA * BigInt(protA.profitLimitPriceMicros)) / quantityScale).toString(),
      state: IntentState.Acknowledged,
      createdAt: t2,
    }
    const oco1Profit: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId: cycle.identity.accountId,
      brokerOrderId: 'cls-oco1-tp',
      clientOrderId: oco1.clientOrderId,
      intentId: oco1.intentId,
      symbol: oco1.symbol,
      side: exitSideA,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: totalA.toString(),
      filledQuantityAtoms: filledProfitA.toString(),
      limitPriceMicros: protA.profitLimitPriceMicros,
      status: OrderStatus.Canceled,
      observedAt: t2,
    }
    const oco1Stop: Order = {
      ...oco1Profit,
      brokerOrderId: 'cls-oco1-sl',
      clientOrderId: `${oco1.clientOrderId}-sl`,
      parentBrokerOrderId: oco1Profit.brokerOrderId,
      orderType: OrderType.StopLimit,
      filledQuantityAtoms: '0',
      stopPriceMicros: protA.stopPriceMicros,
      limitPriceMicros: protA.stopLimitPriceMicros,
    }
    const oco2Profit: Order = {
      ...oco1Profit,
      brokerOrderId: 'cls-oco2-tp',
      clientOrderId: oco2.clientOrderId,
      intentId: oco2.intentId,
      quantityAtoms: residualA.toString(),
      filledQuantityAtoms: '0',
      status: OrderStatus.New,
    }
    const oco2Stop: Order = {
      ...oco1Stop,
      brokerOrderId: 'cls-oco2-sl',
      clientOrderId: `${oco2.clientOrderId}-sl`,
      intentId: oco2.intentId,
      parentBrokerOrderId: oco2Profit.brokerOrderId,
      quantityAtoms: residualA.toString(),
      filledQuantityAtoms: '0',
      status: OrderStatus.Pending,
    }
    const plannedTargetPlan = raw.document.targetPlan
    if (plannedTargetPlan.status !== TargetPlanStatus.Planned) throw new Error('Expected Planned')
    const closure = Result.getOrThrow(
      makeExecutionCycleClosure({
        schemaVersion: legacyCycleClosureSchemaVersion,
        cycleId: cycle.identity.cycleId,
        entryDecisionHash: raw.document.contentHash,
        document: {
          ...raw.document,
          createdAt: t1,
          submissionCutoffAt: cycle.window.executionCloseAt,
          expiresAt: cycle.window.executionCloseAt,
        },
        createdAt: t1,
        expiresAt: cycle.window.executionCloseAt,
      }),
    )
    const signedPos = shortA ? -residualA : residualA
    const pos: Position = {
      schemaVersion: 'bayn.position.v2',
      accountId: cycle.identity.accountId,
      symbol: oco1.symbol,
      quantityAtoms: signedPos.toString(),
      averageEntryPriceMicros: entryA.intent.limitPriceMicros,
      costBasisMicros: ((signedPos * BigInt(entryA.intent.limitPriceMicros)) / quantityScale).toString(),
      marketPriceMicros: entryA.intent.limitPriceMicros,
      marketValueMicros: ((signedPos * BigInt(entryA.intent.limitPriceMicros)) / quantityScale).toString(),
      unrealizedPnlMicros: '0',
      observedAt: t2,
    }
    const account = { ...raw.reconciliation.brokerState.account, observedAt: t2 }
    const orders = [oco1Profit, oco1Stop, oco2Profit, oco2Stop].toSorted((l, r) =>
      l.brokerOrderId.localeCompare(r.brokerOrderId),
    )
    const stateHash = Result.getOrThrow(
      reconciledStateHash({
        account,
        positions: [pos],
        positionsObservedAt: t2,
        orders,
        ordersObservedAt: t2,
        accountingHash: raw.reconciliation.brokerState.accountingHash,
      }),
    )
    const recon: ReconciliationPassResult = {
      ...raw.reconciliation,
      brokerState: {
        ...raw.reconciliation.brokerState,
        account,
        positions: [pos],
        orders,
        positionsObservedAt: t2,
        ordersObservedAt: t2,
        unknownOrderCount: 0,
        reconciliation: {
          ...raw.reconciliation.brokerState.reconciliation,
          expectedHash: stateHash,
          observedHash: stateHash,
          reconciledAt: t2,
          status: ReconciliationStatus.Exact,
          discrepancies: [],
        },
      },
      report: {
        ...raw.reconciliation.report,
        reconciliation: {
          ...raw.reconciliation.report.reconciliation,
          expectedHash: stateHash,
          observedHash: stateHash,
          reconciledAt: t2,
          status: ReconciliationStatus.Exact,
          discrepancies: [],
        },
        metrics: { ...raw.reconciliation.report.metrics, accountingExact: true },
      },
      riskContext: { ...raw.reconciliation.riskContext, unknownMutationCount: 0 },
    }
    const terminalEntryRecord: StoredIntent = {
      intent: { ...entryA.intent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Filled },
      decision: entryA.riskBinding.evaluation.decision as never,
      stateVersion: 4,
      updatedAt: t1,
    }
    const oco1Rec: StoredIntent = { intent: oco1, stateVersion: 4, updatedAt: t1 }
    const oco2Rec: StoredIntent = { intent: oco2, stateVersion: 2, updatedAt: t2 }
    const cancelCalls: string[] = []
    const res = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(t2))
        return yield* advancePositionProtection({
          input: {
            accountId: cycle.identity.accountId,
            authorityGenerationHash: raw.document.bindings.authorityGenerationHash,
            reconciliationIntervalMs: 30_000,
            reconciliationPassTimeoutMs: 30_000,
            strategy: fixtureRuntime,
          },
          cycle,
          document: {
            ...raw.document,
            orderedIntentIds: [entryA.intent.intentId],
            targetPlan: {
              ...plannedTargetPlan,
              targets: [entryA.target],
              intentTargets: [entryA.targetIntent],
            },
            deltaRisk: [entryA.riskBinding],
          },
          protocol: raw.document.strategyDecision as never,
          policy: raw.riskPolicy,
          reconciliation: recon,
          capability: {
            _tag: 'Mutation',
            executionProgram: {
              cancelProtectionOrder: (intentId: string, brokerOrderId: string) =>
                Effect.sync(() => {
                  cancelCalls.push(`${intentId}:${brokerOrderId}`)
                  return { _tag: 'Accepted' as const, phase: 'Fresh' as const, receipt: {} as never }
                }),
            } as never,
          },
          closeDue: true,
          closeExpiresAt: cycle.window.executionCloseAt,
          committedClosure: Effect.succeed(closure),
        })
      }).pipe(
        withFixtureIntentStore({
          read: () => Effect.succeed(Option.some(terminalEntryRecord)),
          protectionForCycle: () => Effect.succeed([terminalEntryRecord, oco1Rec, oco2Rec]),
        }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        Effect.provideService(JevPositionStore, { read: unexpected }),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(res._tag).toBe('PostMutationReconciliation')
    expect(cancelCalls).toEqual([`${oco2.intentId}:${oco2Profit.brokerOrderId}`])
  })

  test('lag and contradictory evidence remain blocked even when replacement OCO is open', async () => {
    const entryAtoms = 100n * quantityScale
    const filledProfitAtoms = 40n * quantityScale
    const residualAtoms = 60n * quantityScale
    const fx = await buildJevV7OcoFixture({
      symbol: 'NFLX',
      short: false,
      totalShares: 100,
      partialShares: entryAtoms,
    })
    const t1 = fx.baseAt
    const t2 = utcInstantFromEpochMillis(Date.parse(t1) + 10_000)
    const staleAt = utcInstantFromEpochMillis(Date.parse(t2) - fx.policy.maxBrokerStateAgeMs - 1_000)
    const terminalEntry: StoredIntent = {
      intent: { ...fx.entryIntent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Filled },
      decision: fx.entryDecision as never,
      stateVersion: 4,
      updatedAt: t1,
    }
    const baseOco1 = fx.makeOcoIntent(entryAtoms, IntentState.Terminal, 'nflx-ctr-oco-1', '1'.repeat(64), t1)
    const baseOco2 = fx.makeOcoIntent(residualAtoms, IntentState.Acknowledged, 'nflx-ctr-oco-2', '2'.repeat(64), t2)
    const oco3 = fx.makeOcoIntent(residualAtoms, IntentState.Acknowledged, 'nflx-ctr-oco-3', '3'.repeat(64), t2)
    const baseOco1Rec: StoredIntent = {
      intent: { ...baseOco1, terminalOutcome: TerminalOutcome.Canceled },
      decision: { ...fx.entryDecision, intentId: baseOco1.intentId, expiresAt: t1 } as never,
      stateVersion: 4,
      updatedAt: t1,
    }
    const baseOco2Rec: StoredIntent = {
      intent: baseOco2,
      decision: { ...fx.entryDecision, intentId: baseOco2.intentId, expiresAt: t2 } as never,
      stateVersion: 2,
      updatedAt: t2,
    }
    const oco3Rec: StoredIntent = {
      intent: oco3,
      decision: { ...fx.entryDecision, intentId: oco3.intentId, expiresAt: t2 } as never,
      stateVersion: 2,
      updatedAt: t2,
    }
    const oco1Profit: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId: fx.accountId,
      brokerOrderId: 'ctr-oco1-tp',
      clientOrderId: baseOco1.clientOrderId,
      intentId: baseOco1.intentId,
      symbol: 'NFLX',
      side: OrderSide.Sell,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: entryAtoms.toString(),
      filledQuantityAtoms: filledProfitAtoms.toString(),
      limitPriceMicros: fx.plan.levels.profitLimitPriceMicros,
      status: OrderStatus.Canceled,
      observedAt: t2,
    }
    const oco1Stop: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId: fx.accountId,
      brokerOrderId: 'ctr-oco1-sl',
      clientOrderId: `${baseOco1.clientOrderId}-sl`,
      intentId: baseOco1.intentId,
      parentBrokerOrderId: oco1Profit.brokerOrderId,
      symbol: 'NFLX',
      side: OrderSide.Sell,
      orderType: OrderType.StopLimit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: entryAtoms.toString(),
      filledQuantityAtoms: '0',
      stopPriceMicros: fx.plan.levels.stopPriceMicros,
      limitPriceMicros: fx.plan.levels.stopLimitPriceMicros,
      status: OrderStatus.Canceled,
      observedAt: t2,
    }
    const makeOco2Orders = (qty: bigint, at = t2, stopParentId = 'ctr-oco2-tp'): [Order, Order] => {
      const p: Order = {
        schemaVersion: 'bayn.order.v3',
        accountId: fx.accountId,
        brokerOrderId: 'ctr-oco2-tp',
        clientOrderId: baseOco2.clientOrderId,
        intentId: baseOco2.intentId,
        symbol: 'NFLX',
        side: OrderSide.Sell,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: qty.toString(),
        filledQuantityAtoms: '0',
        limitPriceMicros: fx.plan.levels.profitLimitPriceMicros,
        status: OrderStatus.New,
        observedAt: at,
      }
      const s: Order = {
        schemaVersion: 'bayn.order.v3',
        accountId: fx.accountId,
        brokerOrderId: 'ctr-oco2-sl',
        clientOrderId: `${baseOco2.clientOrderId}-sl`,
        intentId: baseOco2.intentId,
        parentBrokerOrderId: stopParentId,
        symbol: 'NFLX',
        side: OrderSide.Sell,
        orderType: OrderType.StopLimit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: qty.toString(),
        filledQuantityAtoms: '0',
        stopPriceMicros: fx.plan.levels.stopPriceMicros,
        limitPriceMicros: fx.plan.levels.stopLimitPriceMicros,
        status: OrderStatus.Pending,
        observedAt: at,
      }
      return [p, s]
    }
    const unownedOpenExit: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId: fx.accountId,
      brokerOrderId: 'ctr-unowned-exit',
      clientOrderId: 'ctr-unowned-exit',
      symbol: 'NFLX',
      side: OrderSide.Sell,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: residualAtoms.toString(),
      filledQuantityAtoms: '0',
      limitPriceMicros: fx.plan.levels.profitLimitPriceMicros,
      status: OrderStatus.New,
      observedAt: t2,
    }
    const [oco2Profit, oco2Stop] = makeOco2Orders(residualAtoms)
    const entryOrder = fx.makeEntryOrder(t2, OrderStatus.Filled, entryAtoms)
    const baseOrders = [entryOrder, oco1Profit, oco1Stop, oco2Profit, oco2Stop]
    const baseRecon = fx.makeRecon(t2, [fx.makePosition(t2, residualAtoms)], baseOrders)

    const cases: readonly {
      readonly label: string
      readonly closeDue: boolean
      readonly recon: ReconciliationPassResult
      readonly protective: readonly StoredIntent[]
      readonly submitForOco1?: MutationEvent
    }[] = [
      {
        label: 'position lag 100 > 60',
        closeDue: true,
        recon: fx.makeRecon(t2, [fx.makePosition(t2, entryAtoms)], baseOrders),
        protective: [terminalEntry, baseOco1Rec, baseOco2Rec],
      },
      {
        label: 'position lag 80 > 60',
        closeDue: true,
        recon: fx.makeRecon(t2, [fx.makePosition(t2, 80n * quantityScale)], baseOrders),
        protective: [terminalEntry, baseOco1Rec, baseOco2Rec],
      },
      {
        label: 'replacement qty 100 > 60',
        closeDue: true,
        recon: fx.makeRecon(
          t2,
          [fx.makePosition(t2, residualAtoms)],
          [entryOrder, oco1Profit, oco1Stop, ...makeOco2Orders(entryAtoms)],
        ),
        protective: [
          terminalEntry,
          baseOco1Rec,
          { ...baseOco2Rec, intent: { ...baseOco2, quantityAtoms: entryAtoms.toString() } },
        ],
      },
      {
        label: 'replacement qty 40 < inventory 60',
        closeDue: true,
        recon: fx.makeRecon(
          t2,
          [fx.makePosition(t2, residualAtoms)],
          [entryOrder, oco1Profit, oco1Stop, ...makeOco2Orders(40n * quantityScale)],
        ),
        protective: [
          terminalEntry,
          baseOco1Rec,
          { ...baseOco2Rec, intent: { ...baseOco2, quantityAtoms: (40n * quantityScale).toString() } },
        ],
      },
      {
        label: 'unowned active exit alongside oco1 and oco2',
        closeDue: true,
        recon: fx.makeRecon(t2, [fx.makePosition(t2, residualAtoms)], [...baseOrders, unownedOpenExit]),
        protective: [terminalEntry, baseOco1Rec, baseOco2Rec],
      },
      {
        label: 'overlapping open protection intents oco2 and oco3',
        closeDue: true,
        recon: fx.makeRecon(
          t2,
          [fx.makePosition(t2, residualAtoms)],
          [
            ...baseOrders,
            {
              ...oco2Profit,
              brokerOrderId: 'ctr-oco3-tp',
              clientOrderId: oco3.clientOrderId,
              intentId: oco3.intentId,
            },
          ],
        ),
        protective: [terminalEntry, baseOco1Rec, baseOco2Rec, oco3Rec],
      },
      {
        label: 'stale observedAt on oco2 orders',
        closeDue: true,
        recon: fx.makeRecon(
          t2,
          [fx.makePosition(t2, residualAtoms)],
          [entryOrder, oco1Profit, oco1Stop, ...makeOco2Orders(residualAtoms, staleAt)],
        ),
        protective: [terminalEntry, baseOco1Rec, baseOco2Rec],
      },
      {
        label: 'oco2 Terminal in IntentStore while open on broker',
        closeDue: true,
        recon: baseRecon,
        protective: [
          terminalEntry,
          baseOco1Rec,
          {
            ...baseOco2Rec,
            intent: { ...baseOco2, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Canceled },
          },
        ],
      },
      {
        label: 'oco1 Acknowledged (not Terminal) while oco2 is open',
        closeDue: true,
        recon: baseRecon,
        protective: [
          terminalEntry,
          {
            ...baseOco1Rec,
            intent: (() => {
              const { terminalOutcome: _drop, ...rest } = baseOco1
              return { ...rest, state: IntentState.Acknowledged }
            })(),
          },
          baseOco2Rec,
        ],
      },
      {
        label: 'oco2 createdAt earlier than oco1 createdAt',
        closeDue: true,
        recon: baseRecon,
        protective: [
          terminalEntry,
          baseOco1Rec,
          {
            ...baseOco2Rec,
            intent: { ...baseOco2, createdAt: utcInstantFromEpochMillis(Date.parse(t1) - 1_000) },
          },
        ],
      },
      {
        label: 'mismatched oco2Stop parentBrokerOrderId',
        closeDue: true,
        recon: fx.makeRecon(
          t2,
          [fx.makePosition(t2, residualAtoms)],
          [entryOrder, oco1Profit, oco1Stop, ...makeOco2Orders(residualAtoms, t2, 'wrong-parent-id')],
        ),
        protective: [terminalEntry, baseOco1Rec, baseOco2Rec],
      },
      {
        label: 'reversed position inventory < 0 while oco2 open',
        closeDue: true,
        recon: fx.makeRecon(t2, [fx.makePosition(t2, -10n * quantityScale)], baseOrders),
        protective: [terminalEntry, baseOco1Rec, baseOco2Rec],
      },
      {
        label: 'inexact accounting on closeDue while oco2 open',
        closeDue: true,
        recon: {
          ...baseRecon,
          report: {
            ...baseRecon.report,
            metrics: { ...baseRecon.report.metrics, accountingExact: false },
          },
        },
        protective: [terminalEntry, baseOco1Rec, baseOco2Rec],
      },
      {
        label: 'reconciliation Discrepancy on closeDue while oco2 open',
        closeDue: true,
        recon: {
          ...baseRecon,
          brokerState: {
            ...baseRecon.brokerState,
            reconciliation: { ...baseRecon.brokerState.reconciliation, status: ReconciliationStatus.Discrepancy },
          },
        },
        protective: [terminalEntry, baseOco1Rec, baseOco2Rec],
      },
      {
        label: 'unknownOrderCount > 0 on closeDue while oco2 open',
        closeDue: true,
        recon: {
          ...baseRecon,
          brokerState: { ...baseRecon.brokerState, unknownOrderCount: 1 },
        },
        protective: [terminalEntry, baseOco1Rec, baseOco2Rec],
      },
      {
        label: 'missing historical oco1Stop sibling while oco2 open',
        closeDue: true,
        recon: fx.makeRecon(t2, [fx.makePosition(t2, residualAtoms)], [entryOrder, oco1Profit, oco2Profit, oco2Stop]),
        protective: [terminalEntry, baseOco1Rec, baseOco2Rec],
      },
    ]

    for (const scenario of cases) {
      let mutated = false
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(t2))
          return yield* advancePositionProtection({
            input: {
              accountId: fx.accountId,
              authorityGenerationHash: fx.generationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy: fixtureRuntime,
              intradayMarketData: fx.makeMarketData(fx.entryMid - 0.01, fx.entryMid + 0.01),
            },
            cycle: fx.cycle,
            document: fx.document,
            protocol: fx.native.protocol,
            policy: fx.policy,
            reconciliation: scenario.recon,
            capability: {
              _tag: 'Mutation',
              executionProgram: {
                cancelProtectionOrder: () =>
                  Effect.sync(() => {
                    mutated = true
                    return { _tag: 'Accepted' as const, phase: 'Fresh' as const, receipt: {} as never }
                  }),
              } as never,
            },
            closeDue: scenario.closeDue,
            closeExpiresAt: fx.cycle.window.executionCloseAt,
          })
        }).pipe(
          withFixtureIntentStore({
            read: () => Effect.succeed(Option.some(terminalEntry)),
            protectionForCycle: () => Effect.succeed(scenario.protective),
            commitClosing: () =>
              Effect.sync(() => {
                mutated = true
                return undefined as never
              }),
          }),
          withFixtureMutationStore({
            latest: (id, op) =>
              Effect.succeed(
                id === baseOco1.intentId && op === MutationOperation.Submit ? scenario.submitForOco1 : undefined,
              ),
          }),
          Effect.provideService(JevPositionStore, {
            read: () => Effect.succeed(fx.makePortfolio(scenario.recon, entryAtoms, filledProfitAtoms)),
          }),
          Effect.provide(TestClock.layer()),
        ),
      )
      expect(mutated, scenario.label).toBe(false)
      expect(result, scenario.label).toEqual({
        _tag: 'Step',
        step: {
          _tag: 'Wait',
          observedAt: t2,
          waitReason: 'PROTECTION_AWAITING_RECONCILIATION',
        },
      })
    }
  })

  test('resumeResidualClose propagates IntentStore errors instead of swallowing them as awaiting reconciliation', async () => {
    const raw = await nativeAlphaDecisionFixture({ accountId: 'prot-rec-store-err-acct' })
    const cycle = {
      ...raw.cycle,
      bindings: {
        ...raw.cycle.bindings,
        decisionHash: raw.document.contentHash,
        snapshotId: raw.document.bindings.snapshotId,
      },
    }
    const allPrepared = await Effect.runPromise(
      readPreparedExecutionIntents(raw.document).pipe(
        withFixtureIntentStore({ read: () => Effect.succeed(Option.none()) }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
      ),
    )
    const entryA = allPrepared.find((item) => isBracketProtection(item.intent.protection))!
    const t1 = utcInstantFromEpochMillis(Date.parse(cycle.window.executionCloseAt) - 60_000)
    const shortA = entryA.intent.side === OrderSide.Sell
    const exitSideA = shortA ? OrderSide.Buy : OrderSide.Sell
    const totalA = BigInt(entryA.intent.quantityAtoms)
    const filledProfitA = quantityScale
    const residualA = totalA - filledProfitA
    const protA = entryA.intent.protection!
    if (!isBracketProtection(protA)) throw new Error('Expected bracket protection')

    const ocoIntent: Intent = {
      ...entryA.intent,
      intentId: 'd'.repeat(64),
      clientOrderId: 'oco-store-err-intent',
      side: exitSideA,
      orderType: OrderType.Limit,
      limitPriceMicros: protA.profitLimitPriceMicros,
      notionalLimitMicros: ((totalA * BigInt(protA.profitLimitPriceMicros)) / quantityScale).toString(),
      state: IntentState.Terminal,
      terminalOutcome: TerminalOutcome.Canceled,
      protection: {
        _tag: shortA ? 'EquityShortOco' : 'Oco',
        stopPriceMicros: protA.stopPriceMicros,
        stopLimitPriceMicros: protA.stopLimitPriceMicros,
        profitLimitPriceMicros: protA.profitLimitPriceMicros,
        entryDecisionHash: raw.document.contentHash,
      },
    }
    const partialOcoParent: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId: cycle.identity.accountId,
      brokerOrderId: 'oco-store-err-tp',
      clientOrderId: ocoIntent.clientOrderId,
      intentId: ocoIntent.intentId,
      symbol: ocoIntent.symbol,
      side: exitSideA,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: totalA.toString(),
      filledQuantityAtoms: filledProfitA.toString(),
      limitPriceMicros: protA.profitLimitPriceMicros,
      status: OrderStatus.Canceled,
      observedAt: t1,
    }
    const canceledOcoStop: Order = {
      ...partialOcoParent,
      brokerOrderId: 'oco-store-err-sl',
      clientOrderId: `${ocoIntent.clientOrderId}-sl`,
      parentBrokerOrderId: partialOcoParent.brokerOrderId,
      orderType: OrderType.StopLimit,
      filledQuantityAtoms: '0',
      stopPriceMicros: protA.stopPriceMicros,
      limitPriceMicros: protA.stopLimitPriceMicros,
    }
    const plannedTargetPlan = raw.document.targetPlan
    if (plannedTargetPlan.status !== TargetPlanStatus.Planned) throw new Error('Expected Planned')
    const closure = Result.getOrThrow(
      makeExecutionCycleClosure({
        schemaVersion: legacyCycleClosureSchemaVersion,
        cycleId: cycle.identity.cycleId,
        entryDecisionHash: raw.document.contentHash,
        document: {
          ...raw.document,
          createdAt: t1,
          submissionCutoffAt: cycle.window.executionCloseAt,
          expiresAt: cycle.window.executionCloseAt,
        },
        createdAt: t1,
        expiresAt: cycle.window.executionCloseAt,
      }),
    )
    const signedPos = shortA ? -residualA : residualA
    const pos: Position = {
      schemaVersion: 'bayn.position.v2',
      accountId: cycle.identity.accountId,
      symbol: ocoIntent.symbol,
      quantityAtoms: signedPos.toString(),
      averageEntryPriceMicros: entryA.intent.limitPriceMicros,
      costBasisMicros: ((signedPos * BigInt(entryA.intent.limitPriceMicros)) / quantityScale).toString(),
      marketPriceMicros: entryA.intent.limitPriceMicros,
      marketValueMicros: ((signedPos * BigInt(entryA.intent.limitPriceMicros)) / quantityScale).toString(),
      unrealizedPnlMicros: '0',
      observedAt: t1,
    }
    const account = { ...raw.reconciliation.brokerState.account, observedAt: t1 }
    const orders = [partialOcoParent, canceledOcoStop].toSorted((l, r) =>
      l.brokerOrderId.localeCompare(r.brokerOrderId),
    )
    const stateHash = Result.getOrThrow(
      reconciledStateHash({
        account,
        positions: [pos],
        positionsObservedAt: t1,
        orders,
        ordersObservedAt: t1,
        accountingHash: raw.reconciliation.brokerState.accountingHash,
      }),
    )
    const recon: ReconciliationPassResult = {
      ...raw.reconciliation,
      brokerState: {
        ...raw.reconciliation.brokerState,
        account,
        positions: [pos],
        orders,
        positionsObservedAt: t1,
        ordersObservedAt: t1,
        unknownOrderCount: 0,
        reconciliation: {
          ...raw.reconciliation.brokerState.reconciliation,
          expectedHash: stateHash,
          observedHash: stateHash,
          reconciledAt: t1,
          status: ReconciliationStatus.Discrepancy,
          discrepancies: [],
        },
      },
      report: {
        ...raw.reconciliation.report,
        reconciliation: {
          ...raw.reconciliation.report.reconciliation,
          expectedHash: stateHash,
          observedHash: stateHash,
          reconciledAt: t1,
          status: ReconciliationStatus.Discrepancy,
          discrepancies: [],
        },
        metrics: { ...raw.reconciliation.report.metrics, accountingExact: true },
      },
      riskContext: { ...raw.reconciliation.riskContext, unknownMutationCount: 1 },
    }
    const terminalEntryRecord: StoredIntent = {
      intent: { ...entryA.intent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Filled },
      decision: entryA.riskBinding.evaluation.decision as never,
      stateVersion: 4,
      updatedAt: t1,
    }
    const ocoRecord: StoredIntent = { intent: ocoIntent, stateVersion: 4, updatedAt: t1 }
    const storeFailure = new IntentStoreError({
      failure: 'query',
      operation: 'read',
      message: 'simulated db timeout',
    })
    const res = await Effect.runPromise(
      Effect.result(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(t1))
          return yield* advancePositionProtection({
            input: {
              accountId: cycle.identity.accountId,
              authorityGenerationHash: raw.document.bindings.authorityGenerationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy: fixtureRuntime,
            },
            cycle,
            document: {
              ...raw.document,
              orderedIntentIds: [entryA.intent.intentId],
              targetPlan: {
                ...plannedTargetPlan,
                targets: [entryA.target],
                intentTargets: [entryA.targetIntent],
              },
              deltaRisk: [entryA.riskBinding],
            },
            protocol: raw.document.strategyDecision as never,
            policy: raw.riskPolicy,
            reconciliation: recon,
            capability: { _tag: 'Mutation', executionProgram: { cancelProtectionOrder: unexpected } as never },
            closeDue: true,
            closeExpiresAt: cycle.window.executionCloseAt,
            committedClosure: Effect.succeed(closure),
          })
        }).pipe(
          withFixtureIntentStore({
            read: (id) =>
              id === ocoIntent.intentId ? Effect.fail(storeFailure) : Effect.succeed(Option.some(terminalEntryRecord)),
            protectionForCycle: () => Effect.succeed([terminalEntryRecord, ocoRecord]),
          }),
          withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
          Effect.provideService(JevPositionStore, { read: unexpected }),
          Effect.provide(TestClock.layer()),
        ),
      ),
    )
    expect(Result.isFailure(res)).toBe(true)
    if (Result.isFailure(res)) {
      expect(res.failure).toBeInstanceOf(CycleRunnerError)
      expect(res.failure.failure).toBe('operational')
      expect(res.failure.cause).toBeInstanceOf(IntentStoreError)
    }
  })

  test('lag matrix: approved protection resumption blocks stale lag across canceled/rejected/expired siblings and mixed fills', async () => {
    for (const short of [false, true]) {
      const fx = await buildJevV7OcoFixture({
        symbol: short ? 'INTC' : 'NFLX',
        short,
        totalShares: 100,
        partialShares: 100n * quantityScale,
      })
      const t = '2026-09-04T14:30:44.000Z'
      const rec = (intent: Intent, terminalOutcome?: TerminalOutcome): StoredIntent => ({
        intent: { ...intent, ...(terminalOutcome === undefined ? {} : { terminalOutcome }) },
        stateVersion: 4,
        updatedAt: fx.baseAt,
      })
      const entry = rec({ ...fx.entryIntent, state: IntentState.Terminal }, TerminalOutcome.Filled)
      const old = rec(
        fx.makeOcoIntent(100n * quantityScale, IntentState.Terminal, 'first', '7'.repeat(64)),
        TerminalOutcome.Canceled,
      )
      const pair = (
        a: StoredIntent,
        tag: string,
        parentStatus: BrokerOrderStatus,
        childStatus: BrokerOrderStatus,
        filledProfit: number,
        filledStop: number,
      ) => {
        const common = {
          accountId: fx.accountId,
          assetId: '30000000-0000-4000-8000-000000000001',
          symbol: fx.entryIntent.symbol,
          assetClass: AssetClass.UsEquity as const,
          side: short ? BrokerOrderSide.Buy : BrokerOrderSide.Sell,
          timeInForce: BrokerTimeInForce.Day,
          quantityAtoms: a.intent.quantityAtoms,
          extendedHours: false,
          createdAt: fx.baseAt,
          updatedAt: fx.baseAt,
          observedAt: t,
        }
        const profit: BrokerOrder = {
          ...common,
          brokerOrderId: `p-${tag}`,
          clientOrderId: a.intent.clientOrderId,
          orderType: BrokerOrderType.Limit,
          orderClass: OrderClass.OneCancelsOther,
          filledQuantityAtoms: (quantityScale * BigInt(filledProfit)).toString(),
          limitPriceMicros: fx.plan.levels.profitLimitPriceMicros,
          status: parentStatus,
        }
        const stop: BrokerOrder = {
          ...common,
          clientOrderId: `${profit.clientOrderId}-sl`,
          brokerOrderId: `s-${tag}`,
          parentBrokerOrderId: profit.brokerOrderId,
          stopPriceMicros: fx.plan.levels.stopPriceMicros,
          limitPriceMicros: fx.plan.levels.stopLimitPriceMicros,
          orderType: BrokerOrderType.StopLimit,
          orderClass: OrderClass.Simple,
          status: childStatus,
          filledQuantityAtoms: (quantityScale * BigInt(filledStop)).toString(),
        }
        const parent: BrokerOrder = { ...profit, legs: [stop] }
        const expected = {
          symbol: parent.symbol,
          quantityAtoms: a.intent.quantityAtoms,
          protection: a.intent.protection!,
        }
        Result.getOrThrow(verifyProtectionGroup(parent, expected))
        const contract = (x: BrokerOrder, isStop: boolean): Order => ({
          schemaVersion: 'bayn.order.v3',
          accountId: x.accountId,
          brokerOrderId: x.brokerOrderId,
          clientOrderId: x.clientOrderId,
          intentId: a.intent.intentId,
          symbol: x.symbol,
          side: a.intent.side,
          orderType: isStop ? OrderType.StopLimit : OrderType.Limit,
          timeInForce: TimeInForce.Day,
          quantityAtoms: x.quantityAtoms!,
          filledQuantityAtoms: x.filledQuantityAtoms,
          limitPriceMicros: x.limitPriceMicros!,
          status: alpacaOrderStatusToContract(x.status),
          observedAt: t,
          ...(isStop ? { parentBrokerOrderId: profit.brokerOrderId, stopPriceMicros: x.stopPriceMicros! } : {}),
        })
        const group = {
          ...expected,
          intentId: a.intent.intentId,
          parent: {
            value: parent,
            evidence: {
              requestId: `probe-${tag}`,
              status: 200,
              contentHash: Result.getOrThrow(canonicalHashV1Result(parent)),
              observedAt: t,
            },
          },
        }
        return { orders: [contract(profit, false), contract(stop, true)], group }
      }

      const runCase = async (params: {
        readonly sibling: BrokerOrderStatus
        readonly filledProfit: number
        readonly filledStop: number
        readonly approved: number
        readonly visible: number
        readonly label: string
      }) => {
        const prior = pair(
          old,
          'first',
          BrokerOrderStatus.Canceled,
          params.sibling,
          params.filledProfit,
          params.filledStop,
        )
        const records: StoredIntent[] = [entry, old]
        if (params.approved !== 0) {
          const replacement = fx.makeOcoIntent(
            BigInt(params.approved) * quantityScale,
            IntentState.Approved,
            'rest',
            '8'.repeat(64),
          )
          const decision = {
            ...fx.entryDecision,
            intentId: replacement.intentId,
            expiresAt: '2026-09-04T14:32:00.000Z',
          }
          records.push({ ...rec({ ...replacement, riskDecisionId: decision.decisionId }), decision: decision as never })
        }
        const orders = [fx.makeEntryOrder(t, OrderStatus.Filled, 100n * quantityScale), ...prior.orders]
        const recon = fx.makeRecon(t, [fx.makePosition(t, BigInt(params.visible) * quantityScale)], orders, [
          prior.group,
        ])
        const committed: number[] = []
        const result = await Effect.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(Date.parse(t))
            return yield* advancePositionProtection({
              input: {
                accountId: fx.accountId,
                authorityGenerationHash: fx.generationHash,
                reconciliationIntervalMs: 30_000,
                reconciliationPassTimeoutMs: 30_000,
                strategy: fixtureRuntime,
                intradayMarketData: fx.makeMarketData(fx.entryMid - 0.01, fx.entryMid + 0.01),
              },
              cycle: fx.cycle,
              document: fx.document,
              protocol: fx.native.protocol,
              policy: fx.policy,
              reconciliation: recon,
              capability: { _tag: 'Mutation', executionProgram: { cancelProtectionOrder: unexpected } as never },
              closeDue: false,
              closeExpiresAt: fx.cycle.window.executionCloseAt,
            })
          }).pipe(
            withFixtureIntentStore({
              read: (id) => Effect.succeed(Option.fromUndefinedOr(records.find((a) => a.intent.intentId === id))),
              protectionForCycle: () => Effect.succeed(records),
              commitClosing: (planned, risk) =>
                Effect.sync(() => {
                  committed.push(Number(BigInt(planned.quantityAtoms) / quantityScale))
                  return {
                    record: {
                      intent: { ...planned, state: IntentState.Approved, riskDecisionId: risk.decisionId },
                      decision: risk,
                      stateVersion: 1,
                      updatedAt: t,
                    },
                    deduplicated: false,
                  }
                }),
            }),
            withFixtureMutationStore({
              latest: (id, op) =>
                Effect.succeed(
                  id === old.intent.intentId && op === MutationOperation.Submit
                    ? submitAcceptedEvent(old.intent, 'p-first', fx.baseAt)
                    : undefined,
                ),
            }),
            Effect.provideService(JevPositionStore, {
              read: () =>
                Effect.succeed(
                  fx.makePortfolio(recon, 100n * quantityScale, BigInt(100 - params.visible) * quantityScale),
                ),
            }),
            Effect.provide(TestClock.layer()),
          ),
        )
        const selected =
          result._tag === 'Step' && result.step._tag === 'Execute' && result.step.action === 'SUBMIT'
            ? (committed[0] ?? params.approved)
            : null
        const waitReason = result._tag === 'Step' && result.step._tag === 'Wait' ? result.step.waitReason : undefined
        if (params.visible > 60) {
          expect(selected, params.label).toBeNull()
          expect(committed, params.label).toEqual([])
          expect(waitReason, params.label).toBe('PROTECTION_AWAITING_RECONCILIATION')
        } else {
          expect(selected, params.label).toBe(60)
          expect(committed, params.label).toEqual(params.approved === 60 ? [] : [60])
        }
      }

      for (const sibling of [BrokerOrderStatus.Canceled, BrokerOrderStatus.Rejected, BrokerOrderStatus.Expired]) {
        for (const approved of [0, 60, 100]) {
          for (const visible of [60, 100]) {
            await runCase({
              sibling,
              filledProfit: 40,
              filledStop: 0,
              approved,
              visible,
              label: `${short ? 'short' : 'long'} ${sibling} approved=${approved} visible=${visible}`,
            })
          }
        }
      }

      // Mixed fills (30 profit + 10 stop on unresized 100-share stop): effective remaining ceiling is 60.
      for (const approved of [0, 80, 100]) {
        for (const visible of [60, 80, 100]) {
          await runCase({
            sibling: BrokerOrderStatus.Canceled,
            filledProfit: 30,
            filledStop: 10,
            approved,
            visible,
            label: `${short ? 'short' : 'long'} oldMixed approved=${approved} visible=${visible}`,
          })
        }
      }
    }
  })

  test('90-case protected-state close cancellation matrix passes across long and short', async () => {
    for (const short of [false, true]) {
      const fx = await buildJevV7OcoFixture({
        symbol: short ? 'INTC' : 'NFLX',
        short,
        totalShares: 100,
        partialShares: 100n * quantityScale,
      })
      const t = '2026-09-04T19:56:00.000Z'
      const rec = (intent: Intent, terminalOutcome?: TerminalOutcome): StoredIntent => ({
        intent: { ...intent, ...(terminalOutcome === undefined ? {} : { terminalOutcome }) },
        stateVersion: 4,
        updatedAt: fx.baseAt,
      })
      const entry = rec({ ...fx.entryIntent, state: IntentState.Terminal }, TerminalOutcome.Filled)
      const old = rec(
        fx.makeOcoIntent(100n * quantityScale, IntentState.Terminal, 'first', '7'.repeat(64)),
        TerminalOutcome.Canceled,
      )
      const next = rec(fx.makeOcoIntent(60n * quantityScale, IntentState.Acknowledged, 'rest', '8'.repeat(64)))
      const pair = (
        a: StoredIntent,
        tag: string,
        parentStatus: BrokerOrderStatus,
        childStatus: BrokerOrderStatus,
        filledProfit: number,
        filledStop: number,
        childQty: number,
      ) => {
        const common = {
          accountId: fx.accountId,
          assetId: '30000000-0000-4000-8000-000000000001',
          symbol: fx.entryIntent.symbol,
          assetClass: AssetClass.UsEquity as const,
          side: short ? BrokerOrderSide.Buy : BrokerOrderSide.Sell,
          timeInForce: BrokerTimeInForce.Day,
          quantityAtoms: a.intent.quantityAtoms,
          extendedHours: false,
          createdAt: fx.baseAt,
          updatedAt: fx.baseAt,
          observedAt: t,
        }
        const profit: BrokerOrder = {
          ...common,
          brokerOrderId: `p-${tag}`,
          clientOrderId: a.intent.clientOrderId,
          orderType: BrokerOrderType.Limit,
          orderClass: OrderClass.OneCancelsOther,
          filledQuantityAtoms: (quantityScale * BigInt(filledProfit)).toString(),
          limitPriceMicros: fx.plan.levels.profitLimitPriceMicros,
          status: parentStatus,
        }
        const stop: BrokerOrder = {
          ...common,
          clientOrderId: `${profit.clientOrderId}-sl`,
          brokerOrderId: `s-${tag}`,
          parentBrokerOrderId: profit.brokerOrderId,
          quantityAtoms: (quantityScale * BigInt(childQty)).toString(),
          stopPriceMicros: fx.plan.levels.stopPriceMicros,
          limitPriceMicros: fx.plan.levels.stopLimitPriceMicros,
          orderType: BrokerOrderType.StopLimit,
          orderClass: OrderClass.Simple,
          status: childStatus,
          filledQuantityAtoms: (quantityScale * BigInt(filledStop)).toString(),
        }
        const parent: BrokerOrder = { ...profit, legs: [stop] }
        const expected = {
          symbol: parent.symbol,
          quantityAtoms: a.intent.quantityAtoms,
          protection: a.intent.protection!,
        }
        Result.getOrThrow(verifyProtectionGroup(parent, expected))
        const contract = (x: BrokerOrder, isStop: boolean): Order => ({
          schemaVersion: 'bayn.order.v3',
          accountId: x.accountId,
          brokerOrderId: x.brokerOrderId,
          clientOrderId: x.clientOrderId,
          intentId: a.intent.intentId,
          symbol: x.symbol,
          side: a.intent.side,
          orderType: isStop ? OrderType.StopLimit : OrderType.Limit,
          timeInForce: TimeInForce.Day,
          quantityAtoms: x.quantityAtoms!,
          filledQuantityAtoms: x.filledQuantityAtoms,
          limitPriceMicros: x.limitPriceMicros!,
          status: alpacaOrderStatusToContract(x.status),
          observedAt: t,
          ...(isStop ? { parentBrokerOrderId: profit.brokerOrderId, stopPriceMicros: x.stopPriceMicros! } : {}),
        })
        const group = {
          ...expected,
          intentId: a.intent.intentId,
          parent: {
            value: parent,
            evidence: {
              requestId: `probe-${tag}`,
              status: 200,
              contentHash: Result.getOrThrow(canonicalHashV1Result(parent)),
              observedAt: t,
            },
          },
        }
        return { orders: [contract(profit, false), contract(stop, true)], group }
      }

      const S = BrokerOrderStatus
      for (const history of ['none', 'oldTP', 'oldStop', 'oldMixed', 'oldTPRejected'] as const) {
        for (const type of [
          'regular',
          'pendingCancel',
          'pendingReplace',
          'held',
          'partFill',
          'tooLate',
          'canceled',
          'stale',
          'recoveryOnly',
        ] as const) {
          const prior =
            history === 'none'
              ? null
              : pair(
                  old,
                  'first',
                  S.Canceled,
                  history === 'oldTPRejected' ? S.Rejected : S.Canceled,
                  history === 'oldStop' ? 0 : history === 'oldMixed' ? 30 : 40,
                  history === 'oldStop' ? 40 : history === 'oldMixed' ? 10 : 0,
                  100,
                )
          const [p, s, q] =
            type === 'pendingCancel'
              ? [S.PendingCancel, S.Held, 0]
              : type === 'pendingReplace'
                ? [S.PendingReplace, S.Held, 0]
                : type === 'held'
                  ? [S.Held, S.Held, 0]
                  : type === 'partFill'
                    ? [S.PartiallyFilled, S.Held, 10]
                    : type === 'canceled'
                      ? [S.Canceled, S.Canceled, 0]
                      : [S.New, S.Held, 0]
          const current = pair(next, 'rest', p, s, q, 0, 60 - q)
          const records: StoredIntent[] = [
            entry,
            ...(prior === null ? [] : [old]),
            type === 'canceled' ? rec({ ...next.intent, state: IntentState.Terminal }, TerminalOutcome.Canceled) : next,
          ]
          const [profit, stop] = current.orders
          const orders = [
            fx.makeEntryOrder(t, OrderStatus.Filled, (prior !== null ? 100n : 60n) * quantityScale),
            ...(prior?.orders ?? []),
            profit!,
            stop!,
          ]
          const recon = fx.makeRecon(t, [fx.makePosition(t, BigInt(60 - q) * quantityScale)], orders, [
            ...(prior === null ? [] : [prior.group]),
            current.group,
          ])
          const canceled: string[] = []
          const result = await Effect.runPromise(
            Effect.gen(function* () {
              yield* TestClock.setTime(
                Date.parse(t) +
                  (type === 'tooLate' ? 241_000 : type === 'stale' ? fx.policy.maxBrokerStateAgeMs + 1 : 0),
              )
              return yield* advancePositionProtection({
                input: {
                  accountId: fx.accountId,
                  authorityGenerationHash: fx.generationHash,
                  reconciliationIntervalMs: 30_000,
                  reconciliationPassTimeoutMs: 30_000,
                  strategy: fixtureRuntime,
                },
                cycle: fx.cycle,
                document: fx.document,
                protocol: fx.native.protocol,
                policy: fx.policy,
                reconciliation: recon,
                capability:
                  type === 'recoveryOnly'
                    ? { _tag: 'RecoveryOnly' }
                    : {
                        _tag: 'Mutation',
                        executionProgram: {
                          cancelProtectionOrder: (_intentId: string, brokerOrderId: string) =>
                            Effect.sync(() => {
                              canceled.push(brokerOrderId)
                              return { _tag: 'Accepted' as const, phase: 'Fresh' as const, receipt: {} as never }
                            }),
                        } as never,
                      },
                closeDue: true,
                closeExpiresAt: fx.cycle.window.executionCloseAt,
              })
            }).pipe(
              withFixtureIntentStore({
                read: (id) => Effect.succeed(Option.fromUndefinedOr(records.find((a) => a.intent.intentId === id))),
                protectionForCycle: () => Effect.succeed(records),
              }),
              withFixtureMutationStore({
                latest: (id, op) =>
                  Effect.succeed(
                    id === next.intent.intentId && op === MutationOperation.Submit
                      ? submitAcceptedEvent(next.intent, profit!.brokerOrderId, fx.baseAt)
                      : id === old.intent.intentId && op === MutationOperation.Submit
                        ? submitAcceptedEvent(old.intent, 'p-first', fx.baseAt)
                        : undefined,
                  ),
              }),
              Effect.provideService(JevPositionStore, { read: unexpected }),
              Effect.provide(TestClock.layer()),
            ),
          )
          const label = `${short ? 'short' : 'long'} ${history} ${type}`
          if (['regular', 'held', 'partFill', 'pendingCancel', 'pendingReplace', 'tooLate'].includes(type)) {
            expect(canceled, label).toEqual(['p-rest'])
            expect(result._tag, label).toBe('PostMutationReconciliation')
          } else if (type === 'canceled') {
            expect(canceled, label).toEqual([])
            expect(result, label).toEqual({ _tag: 'Ready' })
          } else if (type === 'recoveryOnly') {
            expect(canceled, label).toEqual([])
            expect(result, label).toEqual({
              _tag: 'Step',
              step: { _tag: 'Wait', observedAt: t, waitReason: 'PROTECTION_CANCEL_PENDING' },
            })
          } else if (type === 'stale' && history !== 'none') {
            expect(canceled, label).toEqual([])
            expect(result, label).toMatchObject({
              _tag: 'Step',
              step: { _tag: 'Wait', waitReason: 'PROTECTION_AWAITING_RECONCILIATION' },
            })
          }
        }
      }
    }
  })

  test('final broker submit guard rejects oversized 100-share close-only OCO against 60-share position in both directions', () => {
    const accountId = 'e6fe16f3-64a4-4921-8928-cadf02f92f98'
    const authorityGenerationHash = '1'.repeat(64)
    const observedAt = '2026-09-04T15:00:00.000Z'
    const limits: ExecutionCapitalLimits = {
      maxGrossNotionalMicros: '100000000000',
      maxOrderNotionalMicros: '50000000000',
      maxPositionNotionalMicros: '75000000000',
      maxDailyLossMicros: '10000000000',
      maxOpenOrders: 10,
    }
    const authResult = makeExecutionAuthority({
      brokerIdentity: Result.getOrThrow(
        makeBrokerIdentity({
          schemaVersion: 'bayn.broker-identity.v2',
          provider: BrokerProvider.Alpaca,
          environment: BrokerEnvironment.Sandbox,
          accountId,
        }),
      ),
      brokerAccess: BrokerAccess.Mutation,
      capitalAuthority: grantedCapitalAuthority(authorityGenerationHash),
      strategy: {
        name: 'jev',
        behaviorHash: '2'.repeat(64),
        parameterHash: '3'.repeat(64),
        parameterSchemaVersion: 'bayn.jev.protocol.v1',
      },
      observedAt,
    })
    if (Result.isFailure(authResult) || authResult.success.brokerAccess !== BrokerAccess.Mutation) {
      throw new Error('Expected mutation execution authority')
    }
    const auth = authResult.success
    const brokerAccount: BrokerAccount = {
      id: accountId,
      status: AccountStatus.Active,
      currency: 'USD',
      cashMicros: '500000000000',
      equityMicros: '500000000000',
      lastEquityMicros: '500000000000',
      buyingPowerMicros: '500000000000',
      cryptoStatus: null,
      cryptoFeeTier: null,
      cashReportingQuantumMicros: '1',
      nonMarginableBuyingPowerMicros: null,
      accountBlocked: false,
      tradingBlocked: false,
      tradeSuspendedByUser: false,
      observedAt,
    }
    const context = {
      closeOnly: true,
      maxBrokerStateAgeMs: 300_000,
      maxNetExposureMicros: '100000000000',
      currentDailyTradedNotionalMicros: '0',
      maxDailyTradedNotionalMicros: '500000000000',
      peakEquityMicros: '500000000000',
      maxDrawdownMicros: '100000000000',
      maximumCryptoEntryTakerFeeBps: null,
    }
    const entryDecisionHash = 'a'.repeat(64)

    for (const short of [false, true]) {
      const symbol = short ? 'INTC' : 'NFLX'
      const signedQty60 = (short ? -60n : 60n) * quantityScale
      const priceMicros = 100_000_000n
      const brokerPosition: BrokerPosition = {
        accountId,
        assetId: 'b0b6dd9d-8b9b-48a9-ba46-b9d54906e415',
        symbol,
        exchange: AssetExchange.Nasdaq,
        assetClass: AssetClass.UsEquity,
        side: short ? PositionSide.Short : PositionSide.Long,
        quantityAtoms: signedQty60.toString(),
        averageEntryPriceMicros: priceMicros.toString(),
        costBasisMicros: ((signedQty60 * priceMicros) / quantityScale).toString(),
        marketPriceMicros: priceMicros.toString(),
        marketValueMicros: ((signedQty60 * priceMicros) / quantityScale).toString(),
        unrealizedPnlMicros: '0',
        observedAt,
      }
      const profitLimitMicros = short ? 96_000_000n : 104_000_000n
      const makeOco = (shares: bigint): Intent => ({
        schemaVersion: 'bayn.execution-intent.v5',
        intentId: (shares === 100n ? 'b' : 'c').repeat(64),
        authorityGenerationHash,
        strategyName: 'jev',
        cycleId: '4'.repeat(64),
        decisionHash: '5'.repeat(64),
        policyHash: '6'.repeat(64),
        accountId,
        clientOrderId: `oco-${symbol}-${shares}`,
        symbol,
        side: short ? OrderSide.Buy : OrderSide.Sell,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: (shares * quantityScale).toString(),
        limitPriceMicros: profitLimitMicros.toString(),
        notionalLimitMicros: (shares * profitLimitMicros).toString(),
        protection: {
          _tag: short ? 'EquityShortOco' : 'Oco',
          stopPriceMicros: short ? '102000000' : '98000000',
          stopLimitPriceMicros: short ? '102100000' : '97900000',
          profitLimitPriceMicros: profitLimitMicros.toString(),
          entryDecisionHash,
        },
        state: IntentState.Approved,
        createdAt: observedAt,
      })
      const snapshot = {
        account: brokerAccount,
        asset: brokerAssetFixture(symbol, observedAt),
        positions: [brokerPosition],
        openOrders: [],
        accountObservedAt: observedAt,
        positionsObservedAt: observedAt,
        ordersObservedAt: observedAt,
        positionsConfirmedAt: observedAt,
        ordersConfirmedAt: observedAt,
      }

      const oversized = validateExecutionBrokerSubmitSnapshot(
        auth,
        limits,
        makeOco(100n),
        snapshot,
        observedAt,
        context,
      )
      expect(Result.isFailure(oversized), `${short ? 'short' : 'long'} 100-share rejected`).toBe(true)
      if (Result.isFailure(oversized)) {
        expect(oversized.failure._tag).toBe('CloseOnlyOrderNotReducing')
      }

      const exact = validateExecutionBrokerSubmitSnapshot(auth, limits, makeOco(60n), snapshot, observedAt, context)
      expect(exact, `${short ? 'short' : 'long'} 60-share allowed`).toMatchObject({ _tag: 'Success' })
    }
  })
})
