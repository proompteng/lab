import { describe, expect, test } from 'bun:test'
import { Cause, Deferred, Effect, Exit, Fiber, Option, Result } from 'effect'
import { TestClock } from 'effect/testing'
import fc from 'fast-check'

import { orderRequestBody } from '../broker/alpaca-mutations/decisions'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import {
  AssetClass,
  OrderClass,
  OrderSide as BrokerOrderSide,
  OrderStatus as BrokerOrderStatus,
  OrderType as BrokerOrderType,
  TimeInForce as BrokerTimeInForce,
  type Order as BrokerOrder,
} from '../broker/alpaca/model'
import { CycleState } from '../cycle/model'
import { makeExecutionCycleClosure } from '../db/execution-cycle-closure'
import { operationalError } from '../errors'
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
  isBracketProtection,
  type Intent,
  type Order,
  type Position,
} from '../execution/contracts'
import { legacyCycleClosureSchemaVersion } from '../execution/legacy-wire'
import { MutationEventType, type MutationEvent } from '../execution/mutations/model'
import { planExecutionIntent, type StoredIntent } from '../execution/intents/domain'
import { canonicalHashV1Result } from '../hash'
import { JevExitReason, type JevExitTarget } from '../jev/exit'
import { nativeJevFixture } from '../jev/native.test-support'
import { JevPositionStore, JevPurpose } from '../jev/portfolio'
import { decodeJevProtocol, candidateJevProtocolV52Document } from '../jev/protocol'
import { jevPricingQuery } from '../jev/runtime'
import { IntradaySnapshotPurpose, type IntradayMarketDataService } from '../market-data/intraday/model'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import { quantityScale } from '../quantity'
import type { ReconciliationPassResult } from '../reconciler'
import type { ExecutionDecisionDocument } from '../shadow-decision-contract'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { TargetPlanStatus } from '../target-planner/model'
import { nativeAlphaDecisionFixture } from '../strategy/intraday-alpha/alpha-decision.test-support'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { withFixtureIntentStore, withFixtureMutationStore } from '../testing/execution-stores.test-support'
import { checkProperty } from '../testing/property-test-support'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { utcInstantFromEpochMillis } from '../time'
import { advanceBe30Batch, dispatchBe30, prepareBe30 } from './be30'
import { abortRatchet } from '../execution/breakeven-ratchet'
import {
  classifyApprovedProtectionIntent,
  classifyBracketLegState,
  coordinateMultiSymbolProtection,
  liquidationDescriptor,
  liquidationReasonUrgency,
  observeBracketLegEvidence,
  type BracketLegObservation,
  type ProtectionCoordinatorEnvelope,
  type ProtectionCoordinatorPriority,
} from './multi-symbol-protection-machine'
import { readPreparedExecutionIntents } from './mutation-intent-interpreter'
import { advancePositionProtection } from './position-protection-interpreter'
import { buildLongStopTarget } from './position-protection.test-support'

const unexpected = () => Effect.die(new Error('unexpected test call'))

const exactReconciliation = (
  base: ReconciliationPassResult,
  observedAt: string,
  positions: readonly Position[],
  orders: readonly Order[],
  protectionGroups?: ReconciliationPassResult['protectionGroups'],
): ReconciliationPassResult => {
  const account = { ...base.brokerState.account, observedAt }
  const sortedOrders = orders.toSorted((left, right) => left.brokerOrderId.localeCompare(right.brokerOrderId))
  const stateHash = Result.getOrThrow(
    reconciledStateHash({
      account,
      positions,
      positionsObservedAt: observedAt,
      orders: sortedOrders,
      ordersObservedAt: observedAt,
      accountingHash: base.brokerState.accountingHash,
    }),
  )
  const receiptMaterial = {
    schemaVersion: 'bayn.paper-reconciliation.v1' as const,
    accountId: account.accountId,
    expectedHash: stateHash,
    observedHash: stateHash,
    status: ReconciliationStatus.Exact,
    discrepancies: [],
    reconciledAt: observedAt,
  }
  const reconciliationId = Result.getOrThrow(canonicalHashV1Result(receiptMaterial))
  const receipt = {
    ...receiptMaterial,
    reconciliationId,
    contentHash: Result.getOrThrow(canonicalHashV1Result({ ...receiptMaterial, reconciliationId })),
  }
  const authority = base.riskContext.authority
  if (authority === null) throw new Error('Expected authority in reconciliation fixture')
  return {
    ...base,
    brokerState: {
      ...base.brokerState,
      account,
      positions,
      orders: sortedOrders,
      positionsObservedAt: observedAt,
      ordersObservedAt: observedAt,
      reconciliation: receipt,
      unknownOrderCount: 0,
    },
    report: {
      ...base.report,
      reconciliation: receipt,
      metrics: { ...base.report.metrics, accountingExact: true },
    },
    riskContext: {
      ...base.riskContext,
      authority: { ...authority, effective: Authority.Execution, kill: KillState.Clear, updatedAt: observedAt },
      authorityObservedAt: observedAt,
      unknownMutationCount: 0,
    },
    ...(protectionGroups === undefined ? {} : { protectionGroups }),
  }
}

const makePosition = (
  accountId: string,
  symbol: string,
  signedQuantityAtoms: bigint,
  priceMicros: string,
  observedAt: string,
): Position => {
  const notional = ((signedQuantityAtoms * BigInt(priceMicros)) / quantityScale).toString()
  return {
    schemaVersion: 'bayn.position.v2',
    accountId,
    symbol,
    quantityAtoms: signedQuantityAtoms.toString(),
    averageEntryPriceMicros: priceMicros,
    costBasisMicros: notional,
    marketPriceMicros: priceMicros,
    marketValueMicros: notional,
    unrealizedPnlMicros: '0',
    observedAt,
  }
}

describe('P0.3 multi-symbol protection coordinator, bracket legs, stop residual, and BE30 outcomes', () => {
  test('multi-symbol partial-stop residual close resumes per-symbol without permanent wait, while multi-consumed same-symbol fails closed', async () => {
    const raw = await nativeAlphaDecisionFixture({ accountId: 'multi-sym-partial-stop-acct' })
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
    const bracketEntries = allPrepared
      .filter((item) => isBracketProtection(item.intent.protection))
      .toSorted((left, right) => left.intent.symbol.localeCompare(right.intent.symbol))
    expect(bracketEntries.length).toBeGreaterThanOrEqual(2)
    const entryA = bracketEntries[0]!
    const entryB = bracketEntries[1]!
    const t0 = raw.document.createdAt
    const closeAt = cycle.window.executionCloseAt
    const t1 = utcInstantFromEpochMillis(Date.parse(closeAt) - 60_000)

    const shortA = entryA.intent.side === OrderSide.Sell
    const exitSideA = shortA ? OrderSide.Buy : OrderSide.Sell
    const totalA = BigInt(entryA.intent.quantityAtoms)
    const filledStopA = quantityScale
    const residualA = totalA - filledStopA
    expect(residualA).toBeGreaterThan(0n)

    const protectionA = entryA.intent.protection
    if (!isBracketProtection(protectionA)) throw new Error('Expected bracket protection on entryA')

    const partialCanceledStopA: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId: cycle.identity.accountId,
      brokerOrderId: 'stop-a-partial',
      clientOrderId: `${entryA.intent.clientOrderId}-sl`,
      intentId: entryA.intent.intentId,
      parentBrokerOrderId: 'parent-a',
      symbol: entryA.intent.symbol,
      side: exitSideA,
      orderType: OrderType.StopLimit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: totalA.toString(),
      filledQuantityAtoms: filledStopA.toString(),
      stopPriceMicros: protectionA.stopPriceMicros,
      limitPriceMicros: protectionA.stopLimitPriceMicros,
      status: OrderStatus.Canceled,
      observedAt: t1,
    }

    const authority = raw.reconciliation.riskContext.authority
    if (authority === null) throw new Error('Expected authority')
    const plannedCloseA = await Effect.runPromise(
      planExecutionIntent(
        {
          schemaVersion: intentPlanSchemaVersion,
          strategyName: cycle.identity.strategyName,
          cycleId: cycle.identity.cycleId,
          decisionHash: raw.document.bindings.strategyDecisionHash,
          policyHash: raw.document.bindings.policyHash,
          accountId: cycle.identity.accountId,
          symbol: entryA.intent.symbol,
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
    const closeIntentANoProt: Intent = {
      ...plannedCloseA,
      state: IntentState.Acknowledged,
      riskDecisionId: entryA.riskBinding.evaluation.decision.decisionId,
    }
    const plannedCloseB = await Effect.runPromise(
      planExecutionIntent(
        {
          schemaVersion: intentPlanSchemaVersion,
          strategyName: cycle.identity.strategyName,
          cycleId: cycle.identity.cycleId,
          decisionHash: raw.document.bindings.strategyDecisionHash,
          policyHash: raw.document.bindings.policyHash,
          accountId: cycle.identity.accountId,
          symbol: entryB.intent.symbol,
          side: entryB.intent.side === OrderSide.Sell ? OrderSide.Buy : OrderSide.Sell,
          orderType: OrderType.Limit,
          timeInForce: TimeInForce.Day,
          quantityAtoms: entryB.intent.quantityAtoms,
          limitPriceMicros: entryB.intent.limitPriceMicros,
          notionalLimitMicros: entryB.intent.notionalLimitMicros,
          ...(raw.document.replanGenerationHash === undefined
            ? {}
            : { replanGenerationHash: raw.document.replanGenerationHash }),
          createdAt: t1,
        },
        { authority },
      ),
    )
    const closeIntentBNoProt: Intent = {
      ...plannedCloseB,
      state: IntentState.Terminal,
      terminalOutcome: TerminalOutcome.Filled,
      riskDecisionId: entryB.riskBinding.evaluation.decision.decisionId,
    }

    const { protection: _riskProtA, ...riskBindingANoProt } = entryA.riskBinding
    const { protection: _riskProtB, ...riskBindingBNoProt } = entryB.riskBinding

    const { refreshedReconciliation: _dropRefreshed, ...plannerInputBase } = raw.document.plannerInput!
    if (raw.document.targetPlan.status !== TargetPlanStatus.Planned) {
      throw new Error('Expected Planned targetPlan')
    }
    const closeDoc: ExecutionDecisionDocument = {
      ...raw.document,
      createdAt: t1,
      submissionCutoffAt: closeAt,
      expiresAt: closeAt,
      orderedIntentIds: [closeIntentANoProt.intentId, closeIntentBNoProt.intentId],
      targetPlan: {
        ...raw.document.targetPlan,
        targets: [
          {
            ...entryA.target,
            symbol: entryA.intent.symbol,
            currentQuantityAtoms: (shortA ? -residualA : residualA).toString(),
            targetQuantityAtoms: '0',
          },
          {
            ...entryB.target,
            symbol: entryB.intent.symbol,
            currentQuantityAtoms: entryB.intent.quantityAtoms,
            targetQuantityAtoms: '0',
          },
        ],
        intentTargets: [
          {
            ...entryA.targetIntent,
            symbol: closeIntentANoProt.symbol,
            side: closeIntentANoProt.side,
            orderType: closeIntentANoProt.orderType,
            timeInForce: closeIntentANoProt.timeInForce,
            quantityAtoms: closeIntentANoProt.quantityAtoms,
          },
          {
            ...entryB.targetIntent,
            symbol: closeIntentBNoProt.symbol,
            side: closeIntentBNoProt.side,
            orderType: closeIntentBNoProt.orderType,
            timeInForce: closeIntentBNoProt.timeInForce,
            quantityAtoms: closeIntentBNoProt.quantityAtoms,
          },
        ],
      },
      deltaRisk: [
        {
          ...riskBindingANoProt,
          limitPriceMicros: closeIntentANoProt.limitPriceMicros,
          notionalLimitMicros: closeIntentANoProt.notionalLimitMicros,
          evaluation: {
            ...entryA.riskBinding.evaluation,
            decision: {
              ...entryA.riskBinding.evaluation.decision,
              intentId: closeIntentANoProt.intentId,
              expiresAt: t1,
            },
          },
        },
        {
          ...riskBindingBNoProt,
          limitPriceMicros: closeIntentBNoProt.limitPriceMicros,
          notionalLimitMicros: closeIntentBNoProt.notionalLimitMicros,
          evaluation: {
            ...entryB.riskBinding.evaluation,
            decision: {
              ...entryB.riskBinding.evaluation.decision,
              intentId: closeIntentBNoProt.intentId,
              expiresAt: t1,
            },
          },
        },
      ],
      plannerInput: {
        ...plannerInputBase,
        brokerState: {
          ...raw.reconciliation.brokerState,
          orders: [partialCanceledStopA],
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
        expiresAt: closeAt,
      }),
    )

    const closeBrokerOrderA: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId: cycle.identity.accountId,
      brokerOrderId: '47a07e77-fbba-4906-a55f-a977bc04de8d',
      clientOrderId: closeIntentANoProt.clientOrderId,
      intentId: closeIntentANoProt.intentId,
      symbol: closeIntentANoProt.symbol,
      side: closeIntentANoProt.side,
      orderType: OrderType.Limit,
      timeInForce: closeIntentANoProt.timeInForce,
      quantityAtoms: closeIntentANoProt.quantityAtoms,
      filledQuantityAtoms: '0',
      limitPriceMicros: closeIntentANoProt.limitPriceMicros,
      status: OrderStatus.New,
      observedAt: closeAt,
    }
    const closeSubmitEventA: MutationEvent = {
      schemaVersion: 'bayn.paper-mutation-event.v1',
      eventId: '3'.repeat(64),
      mutationId: '4'.repeat(64),
      intentId: closeIntentANoProt.intentId,
      sequence: 2,
      operation: MutationOperation.Submit,
      eventType: MutationEventType.SubmitAccepted,
      requestHash: Result.getOrThrow(canonicalHashV1Result(Result.getOrThrow(orderRequestBody(closeIntentANoProt)))),
      consistencyDelayMs: 1_000,
      brokerOrderId: closeBrokerOrderA.brokerOrderId,
      occurredAt: t1,
    }

    const storedById = new Map<string, StoredIntent>()
    for (const item of allPrepared) {
      storedById.set(item.intent.intentId, {
        intent: { ...item.intent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Filled },
        decision: item.riskBinding.evaluation.decision,
        stateVersion: 4,
        updatedAt: t0,
      })
    }
    storedById.set(closeIntentANoProt.intentId, {
      intent: closeIntentANoProt,
      decision: closeDoc.deltaRisk[0]!.evaluation.decision,
      stateVersion: 2,
      updatedAt: t1,
    })
    storedById.set(closeIntentBNoProt.intentId, {
      intent: closeIntentBNoProt,
      decision: closeDoc.deltaRisk[1]!.evaluation.decision,
      stateVersion: 3,
      updatedAt: t1,
    })

    const runWithOrders = (orders: readonly Order[]) => {
      const recon = exactReconciliation(
        raw.reconciliation,
        closeAt,
        [
          makePosition(
            cycle.identity.accountId,
            entryA.intent.symbol,
            shortA ? -residualA : residualA,
            entryA.intent.limitPriceMicros,
            closeAt,
          ),
        ],
        orders,
      )
      return Effect.runPromise(
        TestClock.setTime(Date.parse(closeAt)).pipe(
          Effect.andThen(
            advancePositionProtection({
              input: {
                accountId: cycle.identity.accountId,
                authorityGenerationHash: raw.document.bindings.authorityGenerationHash,
                reconciliationIntervalMs: 30_000,
                reconciliationPassTimeoutMs: 30_000,
                strategy: raw.strategy,
                executionCycleCloseSubmitCutoffAt: t1,
                executionCycleCloseExpiresAt: closeAt,
              },
              cycle,
              document: raw.document,
              protocol: raw.policy.sharedProtocol,
              policy: raw.riskPolicy,
              reconciliation: recon,
              capability: { _tag: 'Mutation', executionProgram: { cancelProtectionOrder: unexpected } as never },
              closeDue: true,
              closeExpiresAt: closeAt,
              committedClosure: Effect.succeed(closure),
            }),
          ),
          withFixtureIntentStore({
            read: (id) => Effect.succeed(Option.fromUndefinedOr(storedById.get(id))),
            protectionForCycle: () =>
              Effect.succeed([storedById.get(entryA.intent.intentId)!, storedById.get(entryB.intent.intentId)!]),
          }),
          withFixtureMutationStore({
            latest: (id, op) =>
              Effect.succeed(
                id === closeIntentANoProt.intentId && op === MutationOperation.Submit ? closeSubmitEventA : undefined,
              ),
          }),
          Effect.provideService(JevPositionStore, { read: unexpected }),
          Effect.provide(TestClock.layer()),
        ),
      )
    }

    // 1. Multi-symbol cycle (planEntries.length > 1) with single consumed partial stop on entryA resumes CANCEL cleanly.
    const resumed = await runWithOrders([{ ...partialCanceledStopA, observedAt: closeAt }, closeBrokerOrderA])
    expect(resumed).toEqual({
      _tag: 'Step',
      step: {
        _tag: 'Execute',
        action: 'CANCEL',
        intentId: closeIntentANoProt.intentId,
        observedAt: closeAt,
      },
    })

    // 2. Multiple consumed stops on the SAME symbol STILL fail closed to PROTECTION_AWAITING_RECONCILIATION.
    const secondConsumedStopA: Order = {
      ...partialCanceledStopA,
      brokerOrderId: 'stop-a-partial-2',
      clientOrderId: `${entryA.intent.clientOrderId}-sl-2`,
      observedAt: closeAt,
    }
    const failClosed = await runWithOrders([
      { ...partialCanceledStopA, observedAt: closeAt },
      secondConsumedStopA,
      closeBrokerOrderA,
    ])
    expect(failClosed).toEqual({
      _tag: 'Step',
      step: {
        _tag: 'Wait',
        waitReason: 'PROTECTION_AWAITING_RECONCILIATION',
        observedAt: closeAt,
      },
    })
  })

  test('symbol[0] urgent Liquidate survives symbol[1] Wait in advancePositionProtection', async () => {
    const raw = await nativeAlphaDecisionFixture({ accountId: 'multi-sym-liq-survives-wait' })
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
    const sorted = allPrepared
      .filter((item) => isBracketProtection(item.intent.protection))
      .toSorted((left, right) => left.intent.symbol.localeCompare(right.intent.symbol))
    expect(sorted.length).toBeGreaterThanOrEqual(2)
    const sym0 = sorted[0]!
    const sym1 = sorted[1]!
    const t0 = raw.document.createdAt
    const t1 = utcInstantFromEpochMillis(Date.parse(t0) + 2_000)

    // sym0: non-viable fractional uncovered residual -> decidePositionProtection yields Liquidate (liquidationRequired: true).
    const short0 = sym0.intent.side === OrderSide.Sell
    const pos0 = makePosition(
      cycle.identity.accountId,
      sym0.intent.symbol,
      short0 ? -500_000_000n : 500_000_000n,
      sym0.intent.limitPriceMicros,
      t1,
    )

    // sym1: whole shares with normalized Pending take-profit and NO raw protectionGroup -> Wait('PROTECTION_AWAITING_RECONCILIATION').
    const short1 = sym1.intent.side === OrderSide.Sell
    const exitSide1 = short1 ? OrderSide.Buy : OrderSide.Sell
    const prot1 = sym1.intent.protection
    if (!isBracketProtection(prot1)) throw new Error('Expected bracket protection on sym1')
    const pos1 = makePosition(
      cycle.identity.accountId,
      sym1.intent.symbol,
      short1 ? -BigInt(sym1.intent.quantityAtoms) : BigInt(sym1.intent.quantityAtoms),
      sym1.intent.limitPriceMicros,
      t1,
    )
    const parent1: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId: cycle.identity.accountId,
      brokerOrderId: 'parent-sym1',
      clientOrderId: sym1.intent.clientOrderId,
      intentId: sym1.intent.intentId,
      symbol: sym1.intent.symbol,
      side: sym1.intent.side,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: sym1.intent.quantityAtoms,
      filledQuantityAtoms: sym1.intent.quantityAtoms,
      limitPriceMicros: sym1.intent.limitPriceMicros,
      status: OrderStatus.Filled,
      observedAt: t1,
    }
    const profit1: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId: cycle.identity.accountId,
      brokerOrderId: 'profit-sym1',
      clientOrderId: `${sym1.intent.clientOrderId}-tp`,
      intentId: sym1.intent.intentId,
      parentBrokerOrderId: 'parent-sym1',
      symbol: sym1.intent.symbol,
      side: exitSide1,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: sym1.intent.quantityAtoms,
      filledQuantityAtoms: '0',
      limitPriceMicros: prot1.profitLimitPriceMicros,
      status: OrderStatus.Pending,
      observedAt: t1,
    }
    const stop1: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId: cycle.identity.accountId,
      brokerOrderId: 'stop-sym1',
      clientOrderId: `${sym1.intent.clientOrderId}-sl`,
      intentId: sym1.intent.intentId,
      parentBrokerOrderId: 'parent-sym1',
      symbol: sym1.intent.symbol,
      side: exitSide1,
      orderType: OrderType.StopLimit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: sym1.intent.quantityAtoms,
      filledQuantityAtoms: '0',
      stopPriceMicros: prot1.stopPriceMicros,
      limitPriceMicros: prot1.stopLimitPriceMicros,
      status: OrderStatus.New,
      observedAt: t1,
    }

    const storedById = new Map<string, StoredIntent>()
    for (const item of allPrepared) {
      storedById.set(item.intent.intentId, {
        intent: { ...item.intent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Filled },
        decision: item.riskBinding.evaluation.decision,
        stateVersion: 4,
        updatedAt: t0,
      })
    }

    const recon = exactReconciliation(raw.reconciliation, t1, [pos0, pos1], [parent1, profit1, stop1])
    const result = await Effect.runPromise(
      TestClock.setTime(Date.parse(t1)).pipe(
        Effect.andThen(
          advancePositionProtection({
            input: {
              accountId: cycle.identity.accountId,
              authorityGenerationHash: raw.document.bindings.authorityGenerationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy: raw.strategy,
            },
            cycle,
            document: raw.document,
            protocol: raw.policy.sharedProtocol,
            policy: raw.riskPolicy,
            reconciliation: recon,
            capability: { _tag: 'Mutation', executionProgram: { cancelProtectionOrder: unexpected } as never },
            closeDue: false,
            closeExpiresAt: cycle.window.executionCloseAt,
            minimumProtectionQuantityAtoms: quantityScale,
            fractionalProtectionSupported: false,
          }),
        ),
        withFixtureIntentStore({
          read: (id) => Effect.succeed(Option.fromUndefinedOr(storedById.get(id))),
          protectionForCycle: () =>
            Effect.succeed([storedById.get(sym0.intent.intentId)!, storedById.get(sym1.intent.intentId)!]),
        }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        Effect.provideService(JevPositionStore, { read: unexpected }),
        Effect.provide(TestClock.layer()),
      ),
    )

    // sym0's urgent Liquidate MUST survive sym1's PROTECTION_AWAITING_RECONCILIATION wait!
    expect(result).toEqual({ _tag: 'Ready', liquidationRequired: true })
  })

  test('simultaneous multi-symbol Liquidate preserves higher-urgency / earlier exitTarget without overwriting', () => {
    const { target: stopTarget } = buildLongStopTarget((bid, stopPrice) => ({
      bidPrice: Math.min(bid, stopPrice - 0.2),
      askPrice: stopPrice - 0.1,
    }))
    const laterProfitTarget: JevExitTarget = {
      ...stopTarget,
      reason: JevExitReason.ProfitTarget,
      observedAt: utcInstantFromEpochMillis(Date.parse(stopTarget.observedAt) + 5_000),
    }

    const coordinated = coordinateMultiSymbolProtection([
      {
        priority: 'LIQUIDATE',
        descriptor: liquidationDescriptor({ id: 'liq-aapl', symbol: 'AAPL', exitTarget: stopTarget }),
        payload: { symbol: 'AAPL', exitTarget: stopTarget },
      },
      {
        priority: 'LIQUIDATE',
        descriptor: liquidationDescriptor({ id: 'liq-msft', symbol: 'MSFT', exitTarget: laterProfitTarget }),
        payload: { symbol: 'MSFT', exitTarget: laterProfitTarget },
      },
      {
        priority: 'LIQUIDATE',
        descriptor: liquidationDescriptor({ id: 'liq-nvda', symbol: 'NVDA', liquidationRequired: true }),
        payload: { symbol: 'NVDA', exitTarget: undefined },
      },
      {
        priority: 'WAIT',
        descriptor: { id: 'wait-meta', symbol: 'META', subRank: 0 },
        payload: { symbol: 'META', exitTarget: undefined },
      },
    ])

    expect(coordinated._tag).toBe('Selected')
    if (coordinated._tag === 'Selected') {
      expect(coordinated.state).toBe('LiquidateSelected')
      expect(coordinated.winner.symbol).toBe('AAPL')
      expect(coordinated.winner.exitTarget).toBe(stopTarget)
      expect(coordinated.anyLiquidationRequired).toBe(true)
    }
  })

  test('liquidationReasonUrgency ranks Xenon exits strictly below stop/release/hold/target and above rebalance', () => {
    expect(liquidationReasonUrgency(JevExitReason.ProtectiveStop)).toBe(0)
    expect(liquidationReasonUrgency(JevExitReason.ProtectionReleased)).toBe(1)
    expect(liquidationReasonUrgency(JevExitReason.MaximumHold)).toBe(2)
    expect(liquidationReasonUrgency(JevExitReason.OppositeBandExit)).toBe(3)
    expect(liquidationReasonUrgency(JevExitReason.RegimeFlipExit)).toBe(4)
    expect(liquidationReasonUrgency(JevExitReason.ProfitTarget)).toBe(5)
    expect(liquidationReasonUrgency(JevExitReason.XenonPhaseClose)).toBe(6)
    expect(liquidationReasonUrgency(JevExitReason.XenonUnmatchedOpening)).toBe(6)
    expect(liquidationReasonUrgency(JevExitReason.XenonRebalance)).toBe(7)
    expect(liquidationReasonUrgency(undefined)).toBe(8)
  })

  test('classifyApprovedProtectionIntent explicitly classifies skip, recovery-only, and submit dispositions', () => {
    const base = {
      closeDue: false,
      observedAt: '2026-09-04T15:00:00.000Z',
      closeExpiresAt: '2026-09-04T20:00:00.000Z',
      decisionExpiresAt: '2026-09-04T15:05:00.000Z',
      recoveryOnly: false,
    } as const
    expect(classifyApprovedProtectionIntent(base)).toEqual({ _tag: 'Submit' })
    expect(classifyApprovedProtectionIntent({ ...base, recoveryOnly: true })).toEqual({ _tag: 'WaitRecoveryOnly' })
    expect(classifyApprovedProtectionIntent({ ...base, closeDue: true })).toEqual({
      _tag: 'Skip',
      reason: 'close-due',
    })
    expect(classifyApprovedProtectionIntent({ ...base, decisionExpiresAt: base.observedAt })).toEqual({
      _tag: 'Skip',
      reason: 'decision-expired',
    })
    expect(classifyApprovedProtectionIntent({ ...base, closeExpiresAt: base.observedAt })).toEqual({
      _tag: 'Skip',
      reason: 'close-window-expired',
    })
  })

  test('bracketLegStateMachine classifies all 7 bracket leg states explicitly from normalized + raw legs', () => {
    const at = '2026-09-04T15:00:00.000Z'
    const ownerIntentId = 'a'.repeat(64)
    const makeNormOrder = (id: string, type: OrderType, status: OrderStatus, parent?: string): Order => ({
      schemaVersion: 'bayn.order.v3',
      accountId: 'acct',
      brokerOrderId: id,
      clientOrderId: `${id}-client`,
      intentId: ownerIntentId,
      ...(parent === undefined ? {} : { parentBrokerOrderId: parent }),
      symbol: 'AAPL',
      side: parent === undefined ? OrderSide.Buy : OrderSide.Sell,
      orderType: type,
      timeInForce: TimeInForce.Day,
      quantityAtoms: '1000000000',
      filledQuantityAtoms: parent === undefined && status === OrderStatus.Filled ? '1000000000' : '0',
      limitPriceMicros: '100000000',
      ...(type === OrderType.StopLimit ? { stopPriceMicros: '99000000' } : {}),
      status,
      observedAt: at,
    })
    const makeRawOrder = (
      id: string,
      type: BrokerOrderType,
      status: BrokerOrderStatus,
      legs?: readonly BrokerOrder[],
    ): BrokerOrder => ({
      accountId: 'acct',
      brokerOrderId: id,
      clientOrderId: `${id}-client`,
      assetId: 'asset-1',
      symbol: 'AAPL',
      assetClass: AssetClass.UsEquity,
      quantityAtoms: '1000000000',
      filledQuantityAtoms: legs !== undefined && status === BrokerOrderStatus.Filled ? '1000000000' : '0',
      status,
      limitPriceMicros: '100000000',
      ...(type === BrokerOrderType.StopLimit ? { stopPriceMicros: '99000000' } : {}),
      createdAt: at,
      submittedAt: at,
      updatedAt: at,
      observedAt: at,
      orderClass: OrderClass.Bracket,
      orderType: type,
      side: legs !== undefined ? BrokerOrderSide.Buy : BrokerOrderSide.Sell,
      timeInForce: BrokerTimeInForce.Day,
      extendedHours: false,
      ...(legs === undefined ? {} : { legs }),
    })

    const filledParent = makeNormOrder('parent', OrderType.Limit, OrderStatus.Filled)
    const openProfit = makeNormOrder('tp', OrderType.Limit, OrderStatus.New, 'parent')
    const openStop = makeNormOrder('sl', OrderType.StopLimit, OrderStatus.New, 'parent')

    // 1. Settled
    expect(
      classifyBracketLegState(
        observeBracketLegEvidence({ open: [], ownerIntentId, bracketParent: filledParent, rawParent: undefined }),
      ),
    ).toBe('Settled')

    // 2. WorkingPair (Accepted profit + Held stop on Filled parent)
    expect(
      classifyBracketLegState(
        observeBracketLegEvidence({
          open: [{ ...openProfit, status: OrderStatus.Pending }, openStop],
          ownerIntentId,
          bracketParent: filledParent,
          rawParent: makeRawOrder('parent', BrokerOrderType.Limit, BrokerOrderStatus.Filled, [
            makeRawOrder('tp', BrokerOrderType.Limit, BrokerOrderStatus.Accepted),
            makeRawOrder('sl', BrokerOrderType.StopLimit, BrokerOrderStatus.Held),
          ]),
        }),
      ),
    ).toBe('WorkingPair')

    // 3. HeldPair
    expect(
      classifyBracketLegState(
        observeBracketLegEvidence({
          open: [openProfit, openStop],
          ownerIntentId,
          bracketParent: filledParent,
          rawParent: makeRawOrder('parent', BrokerOrderType.Limit, BrokerOrderStatus.Filled, [
            makeRawOrder('tp', BrokerOrderType.Limit, BrokerOrderStatus.Held),
            makeRawOrder('sl', BrokerOrderType.StopLimit, BrokerOrderStatus.Held),
          ]),
        }),
      ),
    ).toBe('HeldPair')

    // 4. ParentUnfilled
    expect(
      classifyBracketLegState(
        observeBracketLegEvidence({
          open: [openProfit, openStop],
          ownerIntentId,
          bracketParent: makeNormOrder('parent', OrderType.Limit, OrderStatus.PartiallyFilled),
          rawParent: makeRawOrder('parent', BrokerOrderType.Limit, BrokerOrderStatus.PartiallyFilled, [
            makeRawOrder('tp', BrokerOrderType.Limit, BrokerOrderStatus.New),
            makeRawOrder('sl', BrokerOrderType.StopLimit, BrokerOrderStatus.Held),
          ]),
        }),
      ),
    ).toBe('ParentUnfilled')

    // 5. PendingCancel
    expect(
      classifyBracketLegState(
        observeBracketLegEvidence({
          open: [openProfit, openStop],
          ownerIntentId,
          bracketParent: filledParent,
          rawParent: makeRawOrder('parent', BrokerOrderType.Limit, BrokerOrderStatus.Filled, [
            makeRawOrder('tp', BrokerOrderType.Limit, BrokerOrderStatus.PendingCancel),
            makeRawOrder('sl', BrokerOrderType.StopLimit, BrokerOrderStatus.Held),
          ]),
        }),
      ),
    ).toBe('PendingCancel')

    // 6. PendingReplace (both explicit PendingReplace and normalized Pending without raw legs)
    expect(
      classifyBracketLegState(
        observeBracketLegEvidence({
          open: [openProfit, openStop],
          ownerIntentId,
          bracketParent: filledParent,
          rawParent: makeRawOrder('parent', BrokerOrderType.Limit, BrokerOrderStatus.Filled, [
            makeRawOrder('tp', BrokerOrderType.Limit, BrokerOrderStatus.New),
            makeRawOrder('sl', BrokerOrderType.StopLimit, BrokerOrderStatus.PendingReplace),
          ]),
        }),
      ),
    ).toBe('PendingReplace')
    expect(
      classifyBracketLegState(
        observeBracketLegEvidence({
          open: [{ ...openProfit, status: OrderStatus.Pending }, openStop],
          ownerIntentId,
          bracketParent: filledParent,
          rawParent: undefined,
        }),
      ),
    ).toBe('PendingReplace')

    // 7. OrphanLeg (only stop leg open, missing take-profit)
    expect(
      classifyBracketLegState(
        observeBracketLegEvidence({
          open: [openStop],
          ownerIntentId,
          bracketParent: filledParent,
          rawParent: makeRawOrder('parent', BrokerOrderType.Limit, BrokerOrderStatus.Filled, [
            makeRawOrder('sl', BrokerOrderType.StopLimit, BrokerOrderStatus.New),
          ]),
        }),
      ),
    ).toBe('OrphanLeg')
  })

  const be30ObservedAt = '2026-09-04T14:32:05.000Z'
  const be30Fixture = (symbol = 'AAPL', observedAt = be30ObservedAt) => {
    const v52 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV52Document))
    const entryAt = '2026-09-04T14:30:10.000Z'
    const fixture = nativeJevFixture(JevPurpose.Manage, observedAt, 'be30-outcome-acct', v52)
    if (fixture.portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
    const plan = fixture.portfolio.exitPolicy.plans['AAPL']
    if (plan === undefined) throw new Error('Expected AAPL exit plan')
    const intentId = (symbol === 'AAPL' ? 'a' : 'b').repeat(64)
    const entryFill = fixture.portfolio.entryFills[0]!
    const entryPrice = BigInt(fixture.portfolio.brokerState.positions[0]!.averageEntryPriceMicros)
    const qtyAtoms = fixture.portfolio.brokerState.positions[0]!.quantityAtoms

    const parentRaw: BrokerOrder = {
      accountId: fixture.portfolio.brokerState.account.accountId,
      brokerOrderId: entryFill.brokerOrderId,
      clientOrderId: 'entry-client',
      assetId: 'asset-aapl',
      symbol,
      assetClass: AssetClass.UsEquity,
      quantityAtoms: qtyAtoms,
      filledQuantityAtoms: qtyAtoms,
      status: BrokerOrderStatus.Filled,
      filledAveragePriceMicros: entryPrice.toString(),
      limitPriceMicros: entryPrice.toString(),
      createdAt: entryAt,
      submittedAt: entryAt,
      updatedAt: entryAt,
      observedAt,
      orderClass: OrderClass.Bracket,
      orderType: BrokerOrderType.Limit,
      side: BrokerOrderSide.Buy,
      timeInForce: BrokerTimeInForce.Day,
      extendedHours: false,
      legs: [
        {
          accountId: fixture.portfolio.brokerState.account.accountId,
          brokerOrderId: 'tp-leg-1',
          parentBrokerOrderId: entryFill.brokerOrderId,
          clientOrderId: 'tp-client-1',
          assetId: 'asset-aapl',
          symbol,
          assetClass: AssetClass.UsEquity,
          quantityAtoms: qtyAtoms,
          filledQuantityAtoms: '0',
          status: BrokerOrderStatus.New,
          limitPriceMicros: plan.levels.profitLimitPriceMicros,
          createdAt: entryAt,
          submittedAt: entryAt,
          updatedAt: observedAt,
          observedAt,
          orderClass: OrderClass.Bracket,
          orderType: BrokerOrderType.Limit,
          side: BrokerOrderSide.Sell,
          timeInForce: BrokerTimeInForce.Day,
          extendedHours: false,
        },
        {
          accountId: fixture.portfolio.brokerState.account.accountId,
          brokerOrderId: 'sl-leg-1',
          parentBrokerOrderId: entryFill.brokerOrderId,
          clientOrderId: 'sl-client-1',
          assetId: 'asset-aapl',
          symbol,
          assetClass: AssetClass.UsEquity,
          quantityAtoms: qtyAtoms,
          filledQuantityAtoms: '0',
          status: BrokerOrderStatus.Held,
          stopPriceMicros: plan.levels.stopPriceMicros,
          limitPriceMicros: plan.levels.stopLimitPriceMicros,
          createdAt: entryAt,
          submittedAt: entryAt,
          updatedAt: observedAt,
          observedAt,
          orderClass: OrderClass.Bracket,
          orderType: BrokerOrderType.StopLimit,
          side: BrokerOrderSide.Sell,
          timeInForce: BrokerTimeInForce.Day,
          extendedHours: false,
        },
      ],
    }

    const baseGroup = {
      intentId,
      clientOrderId: parentRaw.clientOrderId,
      symbol,
      quantityAtoms: qtyAtoms,
      protection: {
        _tag: 'Bracket' as const,
        stopPriceMicros: plan.levels.stopPriceMicros,
        stopLimitPriceMicros: plan.levels.stopLimitPriceMicros,
        profitLimitPriceMicros: plan.levels.profitLimitPriceMicros,
      },
      parent: {
        value: parentRaw,
        evidence: { requestId: 'be30-req', status: 200 as const, contentHash: 'b'.repeat(64), observedAt },
      },
    }

    const updatedOrders = fixture.portfolio.brokerState.orders.map((order) =>
      order.brokerOrderId === entryFill.brokerOrderId
        ? { ...order, symbol, status: OrderStatus.Filled, quantityAtoms: qtyAtoms, filledQuantityAtoms: qtyAtoms }
        : order,
    )
    const entryMid = Number(entryPrice) / 1_000_000
    const liquidationQuery = Result.getOrThrow(
      jevPricingQuery(
        fixture.draft,
        v52,
        fixture.snapshot.manifest.calendar,
        observedAt,
        [symbol],
        IntradaySnapshotPurpose.Liquidation,
      ),
    )
    const rawHoldSnapshot = makeIntradayMomentumTestSnapshot(
      v52,
      { ...liquidationQuery, archiveWatermarks: [] },
      { [symbol]: 0 },
    )
    const holdQuoteSnapshot = streamingFixtureFromRaw(
      {
        ...rawHoldSnapshot,
        quotes: rawHoldSnapshot.quotes.map((q) => ({
          ...q,
          feed: 'iex' as const,
          bidPrice: entryMid + 0.35,
          askPrice: entryMid + 0.37,
          bidSize: 500,
          askSize: 500,
          eventAt: observedAt,
          ingestedAt: observedAt,
        })),
      },
      liquidationQuery,
    ).snapshot

    const baseHold = {
      schemaVersion: 'bayn.jev-position-hold.v1' as const,
      entryDecisionHash: fixture.portfolio.entryDecisionHash,
      validUntil: utcInstantFromEpochMillis(Date.parse(observedAt) + 30_000),
      evidence: {
        cycleId: fixture.draft.identity.cycleId,
        sessionDate: fixture.draft.identity.executionSessionDate,
        authorityGenerationHash: fixture.draft.identity.qualificationRunId,
        protocol: v52,
        observedAt,
        portfolio: {
          ...fixture.portfolio,
          protectionIntentIds: [intentId],
          entryFills: [{ ...entryFill, symbol, occurredAt: entryAt }],
          brokerState: {
            ...fixture.portfolio.brokerState,
            orders: updatedOrders,
            positions: fixture.portfolio.brokerState.positions.map((position) => ({ ...position, symbol })),
          },
        },
        source: {
          manifest: holdQuoteSnapshot.manifest,
          rows: Result.getOrThrow(persistIntradayRecordRows(holdQuoteSnapshot)),
        },
      },
    }

    const cycle = {
      ...fixture.draft,
      state: CycleState.Active,
      bindings: {
        decisionHash: fixture.portfolio.entryDecisionHash,
        snapshotId: fixture.snapshot.manifest.contentHash,
      },
      stateVersion: 2,
      createdAt: entryAt,
      updatedAt: observedAt,
    }

    const makeExcursionMarket = (barHigh: number): IntradayMarketDataService => ({
      check: Effect.void,
      verifyReference: unexpected,
      loadSnapshot: (query) =>
        Effect.sync(() => {
          const raw = makeIntradayMomentumTestSnapshot(v52, { ...query, archiveWatermarks: [] }, { [symbol]: 0 })
          return streamingFixtureFromRaw(
            {
              ...raw,
              bars: raw.bars.map((bar) =>
                bar.symbol === symbol
                  ? {
                      ...bar,
                      open: entryMid,
                      high: barHigh,
                      low: entryMid - 0.01,
                      close: barHigh - 0.01,
                      vwap: entryMid,
                    }
                  : bar,
              ),
            },
            query,
          ).snapshot
        }),
    })

    return { observedAt, cycle, fixture, baseHold, baseGroup, makeExcursionMarket, entryMid, intentId }
  }

  const retraceRequired = {
    _tag: 'RetraceExitCheckRequired',
    source: 'BROKER_422_STOP_CROSSED_MARKET',
    currentStopPriceMicros: 98_500_000n,
    targetStopPriceMicros: 100_000_000n,
    existingStopPreserved: true,
    evaluateImmediateProtectiveExit: true,
  } as const

  test.each([
    ['failed', 'ready', 'MSFT'],
    ['ready', 'failed', 'AAPL'],
    ['ready', 'ready', 'AAPL'],
    ['failed', 'failed', undefined],
    ['below', 'failed', undefined],
    ['below', 'below', undefined],
    ['ready', 'interrupted', undefined],
    ['ready', 'defect', undefined],
  ] as const)(
    'BE30 batch %s then %s dispatches only the first ready stop or surfaces the read error',
    async (first, second, expected) => {
      const dispatched: string[] = []
      const reads: string[] = []
      const candidates = [first, second].map((state, index) => {
        const symbol = index === 0 ? 'AAPL' : 'MSFT'
        const { cycle, fixture, baseHold, baseGroup, makeExcursionMarket, entryMid } = be30Fixture(symbol)
        const market = makeExcursionMarket(entryMid + (state === 'below' ? 0.01 : 0.8))
        return {
          cycle,
          calendar: fixture.snapshot.manifest.calendar,
          group: baseGroup,
          hold: baseHold,
          openSymbolStopOrderCount: 1,
          marketData: {
            ...market,
            loadSnapshot: (query) =>
              Effect.gen(function* () {
                reads.push(symbol)
                if (index === 0) yield* Effect.yieldNow
                if (state === 'interrupted') return yield* Effect.interrupt
                if (state === 'defect') return yield* Effect.die(new Error('broken snapshot reader'))
                if (state === 'failed')
                  return yield* operationalError({
                    component: 'market-data',
                    operation: 'excursion',
                    message: symbol,
                  })
                return yield* market.loadSnapshot(query)
              }),
          } satisfies IntradayMarketDataService,
        }
      })
      const result = await Effect.runPromiseExit(
        TestClock.setTime(Date.parse(be30ObservedAt)).pipe(
          Effect.andThen(
            advanceBe30Batch(candidates, ({ expectedGroup }) => {
              dispatched.push(expectedGroup.symbol)
              return Effect.succeed(retraceRequired)
            }),
          ),
          Effect.provide(TestClock.layer()),
        ),
      )
      expect(reads.toSorted()).toEqual(['AAPL', 'MSFT'])
      expect(dispatched).toEqual(expected === undefined ? [] : [expected])
      if (second === 'interrupted') {
        expect(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause)).toBe(true)
      } else if (second === 'defect') {
        expect(Exit.isFailure(result) && Cause.hasDies(result.cause)).toBe(true)
      } else if (expected !== undefined) {
        expect(Exit.isSuccess(result) && result.value).toMatchObject({
          _tag: 'PostMutationReconciliation',
          logContext: { intentId: (expected === 'AAPL' ? 'a' : 'b').repeat(64), mutationAction: 'REPLACE_STOP' },
        })
      } else if (first === 'failed' || second === 'failed') {
        expect(Exit.isFailure(result) && Cause.squash(result.cause)).toMatchObject({
          _tag: 'OperationalError',
          message: first === 'failed' ? 'AAPL' : 'MSFT',
        })
      } else {
        expect(Exit.isSuccess(result) && result.value).toBeUndefined()
      }
    },
  )

  test('BE30 dispatches a ready stop before its deadline and interrupts the slower sibling read', async () => {
    const at = '2026-09-04T14:32:59.500Z'
    const start = Date.parse(at)
    const dispatches: [string, number, number | undefined][] = []
    let interrupted = false
    const siblingStarted = Effect.runSync(Deferred.make<void>())
    const candidates = ['AAPL', 'MSFT'].map((symbol) => {
      const { cycle, fixture, baseHold, baseGroup, makeExcursionMarket, entryMid } = be30Fixture(symbol, at)
      const market = makeExcursionMarket(entryMid + 0.8)
      return {
        cycle,
        calendar: fixture.snapshot.manifest.calendar,
        group: baseGroup,
        hold: baseHold,
        openSymbolStopOrderCount: 1,
        marketData: {
          ...market,
          loadSnapshot: (query) =>
            Effect.gen(function* () {
              if (symbol === 'MSFT') {
                yield* Deferred.succeed(siblingStarted, undefined)
                yield* Effect.sleep(750).pipe(
                  Effect.onInterrupt(() =>
                    Effect.sync(() => {
                      interrupted = true
                    }),
                  ),
                )
              } else {
                yield* Deferred.await(siblingStarted)
              }
              return yield* market.loadSnapshot(query)
            }),
        } satisfies IntradayMarketDataService,
      }
    })
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(start)
        const pass = yield* advanceBe30Batch(candidates, ({ expectedGroup, observedAt, timeoutMs }) => {
          dispatches.push([expectedGroup.symbol, Date.parse(observedAt) - start, timeoutMs])
          return Effect.succeed(retraceRequired)
        }).pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(750)
        return yield* Fiber.join(pass)
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(dispatches).toEqual([['AAPL', 0, 500]])
    expect(result?._tag).toBe('PostMutationReconciliation')
    expect(interrupted).toBe(true)
  })

  test('BE30 distinguishes rejected plans, dispatch results and expiry after preparation', async () => {
    const { observedAt, cycle, fixture, baseHold, baseGroup, makeExcursionMarket, entryMid, intentId } = be30Fixture()
    const input = {
      openSymbolStopOrderCount: 1,
      cycle,
      calendar: fixture.snapshot.manifest.calendar,
      hold: baseHold,
      group: baseGroup,
      marketData: makeExcursionMarket(entryMid + 0.8),
    }

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(observedAt))
        expect(yield* prepareBe30({ ...input, openSymbolStopOrderCount: 2 })).toEqual({
          _tag: 'NotTriggered',
          reason: 'ineligible-group',
        })
        const staleGroup = {
          ...baseGroup,
          parent: {
            ...baseGroup.parent,
            evidence: { ...baseGroup.parent.evidence, observedAt: '2026-09-04T14:30:00.000Z' },
          },
        }
        expect(yield* prepareBe30({ ...input, group: staleGroup })).toEqual({
          _tag: 'StaleQuote',
          reason: 'stale-protection-observation',
        })
        expect(yield* prepareBe30({ ...input, hold: { ...baseHold, validUntil: observedAt } })).toEqual({
          _tag: 'Expired',
          reason: 'expired-before-plan',
        })
        expect(yield* prepareBe30({ ...input, marketData: makeExcursionMarket(entryMid + 0.01) })).toEqual({
          _tag: 'NotTriggered',
          reason: 'below-threshold',
        })
        const prepared = yield* prepareBe30(input)
        if (prepared._tag !== 'Ready') throw new Error('Expected a ready protective stop')
        const aborted = yield* dispatchBe30({
          prepared,
          replace: () => Effect.succeed(abortRatchet('STALE_OR_INVALID_QUOTE', 'stale quote')),
        })
        expect(aborted).toMatchObject({ _tag: 'Aborted', intentId })
        const triggered = yield* dispatchBe30({
          prepared,
          replace: () => Effect.succeed(retraceRequired),
        })
        expect(triggered).toMatchObject({
          _tag: 'Triggered',
          reconciliation: {
            _tag: 'PostMutationReconciliation',
            observedAt,
            logContext: { intentId, mutationAction: 'REPLACE_STOP', mutationPhase: 'CLOSE' },
          },
        })
        yield* TestClock.setTime(Date.parse(prepared.validUntil))
        expect(yield* dispatchBe30({ prepared, replace: () => Effect.die('expired stop must not dispatch') })).toEqual({
          _tag: 'Expired',
          reason: 'expired-before-dispatch',
        })
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test('property: multiSymbolProtectionCoordinatorMachine enforces strict priority ordering independent of symbol permutation', () => {
    const priorities: readonly ProtectionCoordinatorPriority[] = [
      'RECOVER_MUTATION',
      'CANCEL_WORKING',
      'LIQUIDATE',
      'ARM_OR_CANCEL_PROTECTION',
      'WAIT',
    ]
    const priorityRank = (priority: ProtectionCoordinatorPriority): number => priorities.indexOf(priority)
    const stateForPriority: Record<ProtectionCoordinatorPriority, string> = {
      RECOVER_MUTATION: 'RecoverMutationSelected',
      CANCEL_WORKING: 'CancelWorkingSelected',
      LIQUIDATE: 'LiquidateSelected',
      ARM_OR_CANCEL_PROTECTION: 'ProtectionSelected',
      WAIT: 'WaitSelected',
    }
    const baseMs = Date.parse('2026-09-04T15:00:00.000Z')

    checkProperty(
      'multi-symbol-protection-priority-lattice',
      fc.property(
        fc.array(
          fc.record({
            priority: fc.constantFrom(...priorities),
            symbol: fc.constantFrom('AAPL', 'MSFT', 'NVDA', 'META', 'AMZN'),
            subRank: fc.integer({ min: 0, max: 2 }),
            liquidationUrgency: fc.integer({ min: 0, max: 8 }),
            hasExitTarget: fc.boolean(),
            liquidationRequired: fc.boolean(),
            deadlineOffsetSec: fc.option(fc.integer({ min: 0, max: 600 }), { nil: undefined }),
          }),
          { minLength: 0, maxLength: 10 },
        ),
        (items) => {
          const envelopes: readonly ProtectionCoordinatorEnvelope<(typeof items)[number]>[] = items.map(
            (item, index) => ({
              priority: item.priority,
              descriptor: {
                id: `item-${index}`,
                symbol: item.symbol,
                subRank: item.subRank,
                liquidationUrgency: item.liquidationUrgency,
                hasExitTarget: item.hasExitTarget,
                liquidationRequired: item.liquidationRequired,
                ...(item.deadlineOffsetSec === undefined
                  ? {}
                  : { deadlineAt: utcInstantFromEpochMillis(baseMs + item.deadlineOffsetSec * 1_000) }),
              },
              payload: item,
            }),
          )

          const resolution = coordinateMultiSymbolProtection(envelopes)
          if (items.length === 0) {
            expect(resolution).toEqual({ _tag: 'Complete' })
            return
          }
          expect(resolution._tag).toBe('Selected')
          if (resolution._tag !== 'Selected') return

          const bestPriorityRank = Math.min(...items.map((item) => priorityRank(item.priority)))
          const expectedPriority = priorities[bestPriorityRank]!
          expect(resolution.state).toBe(stateForPriority[expectedPriority] as typeof resolution.state)
          expect(resolution.winner.priority).toBe(expectedPriority)

          // If any Liquidate is present and no RecoverMutation/CancelWorking exists, Liquidate NEVER loses to Wait/Arm.
          const hasHigher = items.some(
            (item) => item.priority === 'RECOVER_MUTATION' || item.priority === 'CANCEL_WORKING',
          )
          const liquidations = items.filter((item) => item.priority === 'LIQUIDATE')
          if (!hasHigher && liquidations.length > 0) {
            expect(resolution.state).toBe('LiquidateSelected')
            if (liquidations.some((item) => item.hasExitTarget)) {
              expect(resolution.winner.hasExitTarget).toBe(true)
            }
            expect(resolution.anyLiquidationRequired).toBe(liquidations.some((item) => item.liquidationRequired))
          }
        },
      ),
      250,
    )
  })

  test('property: bracketLegStateMachine is total and only emits WorkingPair on active filled two-leg pairs', () => {
    const factsArb: fc.Arbitrary<BracketLegObservation> = fc.record({
      openLegCount: fc.integer({ min: 0, max: 2 }),
      hasOpenStop: fc.boolean(),
      hasOpenProfit: fc.boolean(),
      parentNotFilled: fc.boolean(),
      hasRawOpenLegs: fc.boolean(),
      rawProfitHeld: fc.boolean(),
      rawAllOpenLegsHeld: fc.boolean(),
      rawLegPendingCancel: fc.boolean(),
      rawLegPendingReplace: fc.boolean(),
      rawLegNonActivePending: fc.boolean(),
      normalizedProfitPending: fc.boolean(),
    })

    checkProperty(
      'bracket-leg-classifier-invariants',
      fc.property(factsArb, (facts) => {
        const state = classifyBracketLegState(facts)
        if (facts.openLegCount === 0) {
          expect(state).toBe('Settled')
          return
        }
        if (state === 'WorkingPair') {
          expect(facts.parentNotFilled).toBe(false)
          expect(facts.rawProfitHeld).toBe(false)
          expect(facts.rawLegPendingCancel).toBe(false)
          expect(facts.rawLegPendingReplace).toBe(false)
          expect(facts.rawLegNonActivePending).toBe(false)
          expect(facts.hasRawOpenLegs || !facts.normalizedProfitPending).toBe(true)
          expect(facts.hasOpenStop && facts.hasOpenProfit).toBe(true)
        }
      }),
      250,
    )
  })
})
