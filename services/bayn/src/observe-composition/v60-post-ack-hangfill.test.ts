import { describe, expect, test } from 'bun:test'
import { Effect, Option, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { orderRequestBody } from '../broker/alpaca-mutations/decisions'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import { BrokerReadError, BrokerReadErrorKind } from '../broker/alpaca/failures'
import {
  AssetClass,
  BrokerRead,
  OrderClass,
  OrderSide as BrokerOrderSide,
  OrderStatus as BrokerOrderStatus,
  OrderType as BrokerOrderType,
  TimeInForce as BrokerTimeInForce,
  type Order as BrokerOrder,
} from '../broker/alpaca/model'
import { BrokerEnvironment } from '../broker/identity'
import { AutonomousCycleSchema, CycleState, CycleTerminalReason, type AutonomousCycle } from '../cycle/model'
import { makeInitialCycle } from '../cycle/store/decisions'
import {
  AccountStatus,
  Authority,
  IntentState,
  KillState,
  OrderSide,
  OrderStatus,
  ReconciliationStatus,
  TerminalOutcome,
  type Intent,
  type Order,
} from '../execution/contracts'
import { executionControllerSuccessorSchedule } from '../execution/controller'
import { ExecutionControllerOutcome } from '../execution/controller-status'
import { decideRecoverySuccess } from '../execution/coordinator-decisions'
import { planExecutionIntent, type StoredIntent } from '../execution/intents/domain'
import { MutationEventType, type MutationEvent } from '../execution/mutations/model'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { canonicalHashV1Result } from '../hash'
import { jevPendingEntryBoundaryCrossed } from '../jev/entry-invalidation'
import { decideJevEntry } from '../jev/decision'
import { nativeJevDecisionEvidence, nativeJevFixture } from '../jev/native.test-support'
import { jevSignalDueAtMs, jevSignalIntervalMs } from '../jev/observation-query'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document } from '../jev/protocol'
import { compileJevEntry, jevPricingQuery } from '../jev/runtime'
import {
  TRIPLE_RISK_FLAGS,
  buildAndDecodeExecutionDoc,
  buildBatchResultForFixture,
  makeScaleFixture,
} from '../jev/xenon-risk.test-support'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { TargetPlanStatus } from '../target-planner/index'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import { quantityScale } from '../quantity'
import type { ReconciliationPassResult } from '../reconciler'
import { reconciledStateHash } from '../reconciliation/broker-model'
import type { ExecutionDecisionDocument } from '../shadow-decision-contract'
import { makeJevStrategyRuntime } from '../strategy'
import { isShortExitPlan } from '../strategy/funded-exit-plan'
import { isProtectedEntryTarget } from '../strategy/runtime-decision'
import { makeJevMarketTestSnapshot } from '../testing/jev-market-fixture'
import { withFixtureIntentStore, withFixtureMutationStore } from '../testing/execution-stores.test-support'
import { provenance } from '../testing/runtime-fixtures'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { utcInstantFromEpochMillis } from '../time'
import { effectiveWaitingDeadlineAt } from './cycle-scheduler-machines'
import { decisionBrokerRead } from './observe-composition-harness.test-support'
import {
  decideExecutionIntentTerminalDisposition,
  decidePreparedMutationIntent,
  executionSubmitExpiresAt,
} from './mutation-decisions'
import {
  effectiveEntryOrderExpiresAt,
  prepareExpiredEntryCancellation,
  prepareMutationIntent,
} from './mutation-intent-interpreter'
import { computeExecutionAdvanceDeadline, ExecutionDeadlineReason } from './recovery-driver/deadlines'

const DEFAULT_DEADLINE_POLICY = {
  recoveryDelayMs: 30_000,
  financialFreshnessMs: 30_000,
  sessionCloseStartLeadMs: 5 * 60_000,
} as const

const MAX_BROKER_AGE_MS = 60_000
const TEST_ASSET_ID = '30000000-0000-4000-8000-000000000001'

const acceptedSubmitFor = (intent: Intent, brokerOrderId: string, occurredAt: string): MutationEvent => ({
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
})

const makeV60Scenario = async (options?: Parameters<typeof makeScaleFixture>[0]) => {
  const fx = makeScaleFixture(options)
  const isV60 = (options?.protocolDocument ?? candidateJevProtocolV60Document) === candidateJevProtocolV60Document
  const featureFlags = isV60 ? TRIPLE_RISK_FLAGS : undefined
  const batch = await buildBatchResultForFixture(fx, featureFlags)
  const decision = Result.getOrThrow(
    decideJevEntry(batch.evidence, featureFlags === undefined ? undefined : { featureFlags }),
  )
  const pricingAt = new Date(Date.parse(batch.decidedAt) + 20).toISOString()
  const pricingSnapshot = fx.makePricingSnapshot(decision.selectedSymbols, pricingAt)
  const compiled = Result.getOrThrow(
    compileJevEntry(decision, fx.snapshot, pricingSnapshot, featureFlags === undefined ? undefined : { featureFlags }),
  )
  const document = await buildAndDecodeExecutionDoc(fx, compiled)
  const strategy = makeJevStrategyRuntime(fx.protocol, provenance)
  const policy = Result.getOrThrow(
    strategyExecutionRiskPolicy(fx.portfolio.brokerState.account.accountId, strategy, BrokerEnvironment.Sandbox),
  )
  const initialCycle = {
    ...makeInitialCycle(fx.draft, document.createdAt),
    state: CycleState.Active,
    bindings: { snapshotId: document.bindings.snapshotId, decisionHash: document.contentHash },
    stateVersion: 2,
    updatedAt: document.createdAt,
  }
  const cycle = Schema.decodeUnknownSync(AutonomousCycleSchema)(initialCycle)
  const authority = {
    schemaVersion: 'bayn.paper-authority.v1' as const,
    generationHash: document.bindings.authorityGenerationHash,
    maximum: Authority.Execution,
    effective: Authority.Execution,
    kill: KillState.Clear,
    version: 2,
    updatedAt: document.createdAt,
  }
  const planned = await Effect.runPromise(
    Effect.forEach(document.targetPlan.intentTargets, (targetIntent, index) => {
      const risk = document.deltaRisk[index]!
      return planExecutionIntent(
        {
          schemaVersion: 'bayn.intent-plan.v3',
          ...targetIntent,
          limitPriceMicros: risk.limitPriceMicros,
          notionalLimitMicros: risk.notionalLimitMicros,
          ...(risk.protection === undefined ? {} : { protection: risk.protection }),
          ...(document.replanGenerationHash === undefined
            ? {}
            : { replanGenerationHash: document.replanGenerationHash }),
          createdAt: document.createdAt,
        },
        { authority },
      )
    }),
  )
  return { fx, decision, compiled, document, policy, cycle, authority, planned, pricingSnapshot }
}

const makeTwoLegV60Scenario = async () => {
  const base = await makeV60Scenario({ minute: 60 })
  if (base.document.targetPlan.status !== TargetPlanStatus.Planned) {
    throw new Error('Expected planned targetPlan')
  }
  const target0 = base.document.targetPlan.targets[0]!
  const intentTarget0 = base.document.targetPlan.intentTargets[0]!
  const risk0 = base.document.deltaRisk[0]!
  const secondSymbol = target0.symbol === 'MSFT' ? 'NVDA' : 'MSFT'
  const target1 = { ...target0, symbol: secondSymbol }
  const intentTarget1 = { ...intentTarget0, symbol: secondSymbol }
  const secondIntent = await Effect.runPromise(
    planExecutionIntent(
      {
        schemaVersion: 'bayn.intent-plan.v3',
        ...intentTarget1,
        limitPriceMicros: risk0.limitPriceMicros,
        notionalLimitMicros: risk0.notionalLimitMicros,
        ...(risk0.protection === undefined ? {} : { protection: risk0.protection }),
        ...(base.document.replanGenerationHash === undefined
          ? {}
          : { replanGenerationHash: base.document.replanGenerationHash }),
        createdAt: base.document.createdAt,
      },
      { authority: base.authority },
    ),
  )
  const { decisionId: _ignoredDecisionId, ...decision0Material } = risk0.evaluation.decision
  const decision1Material = {
    ...decision0Material,
    intentId: secondIntent.intentId,
  }
  const risk1DecisionId = Result.getOrThrow(canonicalHashV1Result(decision1Material))
  const risk1 = {
    ...risk0,
    intentId: secondIntent.intentId,
    evaluation: {
      ...risk0.evaluation,
      input: {
        ...risk0.evaluation.input,
        symbol: secondSymbol,
      },
      decision: {
        ...decision1Material,
        decisionId: risk1DecisionId,
      },
    },
  }
  const { contentHash: _ignoredHash, ...docBody } = base.document
  const updatedBody = {
    ...docBody,
    targetPlan: {
      ...base.document.targetPlan,
      targets: [target0, target1],
      intentTargets: [intentTarget0, intentTarget1] as [typeof intentTarget0, ...(typeof intentTarget0)[]],
    },
    deltaRisk: [risk0, risk1],
    orderedIntentIds: [base.planned[0]!.intentId, secondIntent.intentId],
  }
  const document: ExecutionDecisionDocument = {
    ...updatedBody,
    contentHash: Result.getOrThrow(canonicalHashV1Result(updatedBody)),
  }
  const cycle = Schema.decodeUnknownSync(AutonomousCycleSchema)({
    ...base.cycle,
    bindings: { ...base.cycle.bindings, decisionHash: document.contentHash },
  })
  return {
    ...base,
    document,
    cycle,
    planned: [base.planned[0]!, secondIntent],
  }
}

const makeLiquidationSource = (
  fx: ReturnType<typeof makeScaleFixture>,
  decision: ReturnType<typeof makeV60Scenario> extends Promise<infer T>
    ? T extends { decision: infer D }
      ? D
      : never
    : never,
  symbol: string,
  observedAt: string,
  bidPrice: number,
  askPrice: number,
  overrides?: { readonly bidSize?: number; readonly askSize?: number; readonly quoteEventAt?: string },
) => {
  const query = Result.getOrThrow(
    jevPricingQuery(fx.draft, fx.protocol, fx.calendar, observedAt, [symbol], IntradaySnapshotPurpose.Liquidation),
  )
  const raw = makeJevMarketTestSnapshot(fx.protocol, { ...query, archiveWatermarks: [] }, { [symbol]: 0.02 }, 10)
  const eventAt = overrides?.quoteEventAt ?? observedAt
  const snapshot = streamingFixtureFromRaw(
    {
      ...raw,
      quotes: raw.quotes.map((quote) => ({
        ...quote,
        eventAt,
        ingestedAt: eventAt,
        bidPrice,
        askPrice,
        bidSize: overrides?.bidSize ?? 5_000,
        askSize: overrides?.askSize ?? 5_000,
      })),
    },
    query,
  ).snapshot
  return {
    manifest: snapshot.manifest,
    rows: Result.getOrThrow(persistIntradayRecordRows(snapshot)),
    decision,
  }
}

const makeReconciliationAt = (
  document: ExecutionDecisionDocument,
  sessionDate: `${number}-${number}-${number}`,
  evaluatedAt: string,
  orders: readonly Order[],
  positions: readonly {
    readonly symbol: string
    readonly quantityAtoms: string
    readonly priceMicros: string
  }[] = [],
  effectiveAuthority: Authority = Authority.Execution,
): ReconciliationPassResult => {
  const accountId = document.bindings.accountId
  const authority = {
    schemaVersion: 'bayn.paper-authority.v1' as const,
    generationHash: document.bindings.authorityGenerationHash,
    maximum: Authority.Execution,
    effective: effectiveAuthority,
    kill: effectiveAuthority === Authority.Execution ? KillState.Clear : KillState.Active,
    version: 2,
    updatedAt: evaluatedAt,
  }
  const normalizedPositions = positions.map((pos) => {
    const qty = BigInt(pos.quantityAtoms)
    const px = BigInt(pos.priceMicros)
    const mv = ((qty * px) / quantityScale).toString()
    return {
      schemaVersion: 'bayn.position.v2' as const,
      accountId,
      symbol: pos.symbol,
      quantityAtoms: pos.quantityAtoms,
      averageEntryPriceMicros: pos.priceMicros,
      costBasisMicros: mv,
      marketPriceMicros: pos.priceMicros,
      marketValueMicros: mv,
      unrealizedPnlMicros: '0',
      observedAt: evaluatedAt,
    }
  })
  const baseState = {
    schemaVersion: 'bayn.broker-state.v2' as const,
    account: {
      schemaVersion: 'bayn.paper-account-snapshot.v2' as const,
      accountId,
      status: AccountStatus.Active,
      currency: 'USD' as const,
      cashMicros: '93005280000',
      equityMicros: '93005280000',
      buyingPowerMicros: '372021120000',
      cryptoFeeTier: null,
      observedAt: evaluatedAt,
    },
    positions: normalizedPositions,
    positionsObservedAt: evaluatedAt,
    orders,
    ordersObservedAt: evaluatedAt,
    unknownOrderCount: 0,
    accountingHash: 'b'.repeat(64),
    reconciliation: {
      schemaVersion: 'bayn.paper-reconciliation.v1' as const,
      reconciliationId: 'c'.repeat(64),
      accountId,
      status: ReconciliationStatus.Exact,
      expectedHash: 'd'.repeat(64),
      observedHash: 'd'.repeat(64),
      contentHash: 'e'.repeat(64),
      discrepancies: [] as const,
      reconciledAt: evaluatedAt,
    },
  }
  const stateHash = Result.getOrThrow(reconciledStateHash(baseState))
  const brokerState = {
    ...baseState,
    reconciliation: {
      ...baseState.reconciliation,
      expectedHash: stateHash,
      observedHash: stateHash,
    },
  }
  return {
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
      dayStartEquityMicros: '93005280000',
      peakEquityMicros: '93005280000',
    },
  }
}

const makeBracketBrokerOrder = (
  intent: Intent,
  brokerOrderId: string,
  observedAt: string,
  status: BrokerOrderStatus = BrokerOrderStatus.New,
  filledQuantityAtoms = '0',
  legStatus: BrokerOrderStatus = BrokerOrderStatus.Held,
): BrokerOrder => {
  const short = intent.protection?._tag === 'EquityShortBracket'
  const exitSide = short ? BrokerOrderSide.Buy : BrokerOrderSide.Sell
  const protection = intent.protection
  if (protection === undefined || (protection._tag !== 'Bracket' && protection._tag !== 'EquityShortBracket')) {
    throw new Error('Expected bracket protection')
  }
  return {
    accountId: intent.accountId,
    assetId: TEST_ASSET_ID,
    brokerOrderId,
    clientOrderId: intent.clientOrderId,
    symbol: intent.symbol,
    assetClass: AssetClass.UsEquity,
    side: short ? BrokerOrderSide.Sell : BrokerOrderSide.Buy,
    orderType: BrokerOrderType.Limit,
    timeInForce: BrokerTimeInForce.Day,
    orderClass: OrderClass.Bracket,
    quantityAtoms: intent.quantityAtoms,
    filledQuantityAtoms,
    limitPriceMicros: intent.limitPriceMicros,
    extendedHours: false,
    status,
    createdAt: intent.createdAt,
    submittedAt: intent.createdAt,
    updatedAt: observedAt,
    observedAt,
    legs: [
      {
        accountId: intent.accountId,
        assetId: TEST_ASSET_ID,
        brokerOrderId: `${brokerOrderId.slice(0, 35)}a`,
        parentBrokerOrderId: brokerOrderId,
        clientOrderId: `${intent.clientOrderId}-tp`,
        symbol: intent.symbol,
        assetClass: AssetClass.UsEquity,
        side: exitSide,
        orderType: BrokerOrderType.Limit,
        timeInForce: BrokerTimeInForce.Day,
        orderClass: OrderClass.Bracket,
        quantityAtoms: intent.quantityAtoms,
        filledQuantityAtoms: '0',
        limitPriceMicros: protection.profitLimitPriceMicros,
        extendedHours: false,
        status: legStatus,
        createdAt: intent.createdAt,
        submittedAt: intent.createdAt,
        updatedAt: observedAt,
        observedAt,
      },
      {
        accountId: intent.accountId,
        assetId: TEST_ASSET_ID,
        brokerOrderId: `${brokerOrderId.slice(0, 35)}b`,
        parentBrokerOrderId: brokerOrderId,
        clientOrderId: `${intent.clientOrderId}-sl`,
        symbol: intent.symbol,
        assetClass: AssetClass.UsEquity,
        side: exitSide,
        orderType: BrokerOrderType.StopLimit,
        timeInForce: BrokerTimeInForce.Day,
        orderClass: OrderClass.Bracket,
        quantityAtoms: intent.quantityAtoms,
        filledQuantityAtoms: '0',
        stopPriceMicros: protection.stopPriceMicros,
        limitPriceMicros: protection.stopLimitPriceMicros,
        extendedHours: false,
        status: legStatus,
        createdAt: intent.createdAt,
        submittedAt: intent.createdAt,
        updatedAt: observedAt,
        observedAt,
      },
    ],
  }
}

const runPrepare = (args: {
  readonly document: ExecutionDecisionDocument
  readonly cycle: AutonomousCycle
  readonly policy: Awaited<ReturnType<typeof makeV60Scenario>>['policy']
  readonly sessionDate: `${number}-${number}-${number}`
  readonly evaluatedAt: string
  readonly intents: ReadonlyMap<string, StoredIntent>
  readonly submits: ReadonlyMap<string, MutationEvent>
  readonly cancels?: ReadonlyMap<string, MutationEvent>
  readonly orders: readonly Order[]
  readonly positions?: readonly {
    readonly symbol: string
    readonly quantityAtoms: string
    readonly priceMicros: string
  }[]
  readonly allowSubmit?: boolean
  readonly allowCancel?: boolean
  readonly drainOpenOrders?: boolean
  readonly effectiveAuthority?: Authority
  readonly nowInstant?: string
}) => {
  const reconciliation = makeReconciliationAt(
    args.document,
    args.sessionDate,
    args.evaluatedAt,
    args.orders,
    args.positions,
    args.effectiveAuthority,
  )
  return Effect.runPromise(
    prepareMutationIntent(
      {
        accountId: args.document.bindings.accountId,
        authorityGenerationHash: args.document.bindings.authorityGenerationHash,
        mutationPhase: 'ENTRY',
      },
      { executionModel: candidateJevProtocolV60Document.executionModel },
      args.policy,
      args.cycle,
      args.document,
      Effect.succeed(reconciliation),
      args.allowSubmit ?? true,
      args.drainOpenOrders ?? false,
      {
        now: Effect.succeed(args.nowInstant ?? args.evaluatedAt),
        readFacts: () =>
          Effect.succeed({
            snapshot: {
              contentHash: args.document.bindings.snapshotContentHash,
              finalizedAt: args.document.bindings.snapshotFinalizedAt,
            },
            reconciliation,
            authority: reconciliation.riskContext.authority!,
            evaluatedAt: args.evaluatedAt,
          }),
        restrictAuthority: () => Effect.die(new Error('unexpected authority restriction')),
      },
      ...(args.allowCancel === undefined ? [] : [args.allowCancel]),
    ).pipe(
      withFixtureIntentStore({
        read: (id) => Effect.succeed(Option.fromUndefinedOr(args.intents.get(id))),
      }),
      withFixtureMutationStore({
        latest: (id, op) =>
          Effect.succeed(op === MutationOperation.Submit ? args.submits.get(id) : args.cancels?.get(id)),
      }),
    ),
  )
}

describe('V60 PAPER post-ack hang-fill prevention', () => {
  test('an approved entry expires at the next signal even when its risk approval remains valid', async () => {
    const base = await makeV60Scenario({ minute: 60 })
    const target = base.document.strategyDecision
    if (!isProtectedEntryTarget(target)) throw new Error('Expected protected entry target')
    const rangeEnd = Date.parse(String(target.evidence.observation.manifest['rangeEndAt']))
    const due = jevSignalDueAtMs(rangeEnd + jevSignalIntervalMs, base.fx.protocol)
    const rollover = utcInstantFromEpochMillis(due)
    const before = utcInstantFromEpochMillis(due - 1)
    const risk = base.document.deltaRisk[0]!
    const { decisionId: _id, ...approval } = risk.evaluation.decision
    const material = { ...approval, expiresAt: utcInstantFromEpochMillis(due + 15_000) }
    expect(material.expiresAt < base.cycle.window.submissionCutoffAt).toBe(true)
    const decision = { ...material, decisionId: Result.getOrThrow(canonicalHashV1Result(material)) }
    const { contentHash: _hash, ...body } = base.document
    const updated = {
      ...body,
      deltaRisk: [{ ...risk, evaluation: { ...risk.evaluation, decision } }, ...body.deltaRisk.slice(1)],
    }
    const document = { ...updated, contentHash: Result.getOrThrow(canonicalHashV1Result(updated)) }
    const cycle = Schema.decodeUnknownSync(AutonomousCycleSchema)({
      ...base.cycle,
      bindings: { ...base.cycle.bindings, decisionHash: document.contentHash },
    })
    const intent = base.planned[0]!
    const approved: StoredIntent = {
      intent: { ...intent, state: IntentState.Approved, riskDecisionId: decision.decisionId },
      decision,
      stateVersion: 1,
      updatedAt: document.createdAt,
    }
    const prepare = (evaluatedAt: string) =>
      runPrepare({
        document,
        cycle,
        policy: base.policy,
        sessionDate: base.fx.sessionDate,
        evaluatedAt,
        intents: new Map([[intent.intentId, approved]]),
        submits: new Map(),
        orders: [],
      })
    expect(await prepare(before)).toEqual({
      _tag: 'Execute',
      action: 'SUBMIT',
      intentId: intent.intentId,
      observedAt: before,
      submitExpiresAt: rollover,
      zeroExposureEntry: true,
    })
    expect(await prepare(rollover)).toEqual({ _tag: 'Block', reason: CycleTerminalReason.Risk, observedAt: rollover })
  })

  test('1. exact expiry wake scheduling caps V60 at next signal window rollover and wakes before 30s default', async () => {
    const scenario = await makeV60Scenario({ minute: 60 })
    const { fx, document, cycle, policy, planned } = scenario
    expect(document.targetPlan.intentTargets.length).toBeGreaterThanOrEqual(1)
    const entryIntent = planned[0]!
    const entryRisk = document.deltaRisk[0]!
    const entryTarget = document.strategyDecision
    if (!isProtectedEntryTarget(entryTarget)) throw new Error('Expected protected entry target')

    const rangeEndMs = Date.parse(String(entryTarget.evidence.observation.manifest['rangeEndAt']))
    const nextWindowAt = utcInstantFromEpochMillis(jevSignalDueAtMs(rangeEndMs + jevSignalIntervalMs, fx.protocol))
    const lateDecisionExpiresAt = utcInstantFromEpochMillis(rangeEndMs + 65_000)
    const lateDoc = {
      ...document,
      deltaRisk: document.deltaRisk.map((risk, idx) =>
        idx === 0
          ? {
              ...risk,
              evaluation: {
                ...risk.evaluation,
                decision: { ...risk.evaluation.decision, expiresAt: lateDecisionExpiresAt },
                input: { ...risk.evaluation.input, freshUntil: lateDecisionExpiresAt },
              },
            }
          : risk,
      ),
    }

    const baseExpiry = executionSubmitExpiresAt(lateDoc.submissionCutoffAt, entryRisk.evaluation.decision.expiresAt)
    expect(effectiveEntryOrderExpiresAt(lateDoc, lateDoc.submissionCutoffAt, lateDecisionExpiresAt)).toBe(nextWindowAt)
    const checkAt = utcInstantFromEpochMillis(Date.parse(document.createdAt) + 500)
    const accepted = acceptedSubmitFor(entryIntent, '11111111-1111-4111-8111-111111111111', document.createdAt)
    const pending = Result.getOrThrow(decidePreparedMutationIntent(entryIntent, accepted))
    if (pending._tag !== 'Pending') throw new Error('Expected pending')

    const records = new Map<string, StoredIntent>(
      planned.map((intent, idx) => [
        intent.intentId,
        {
          intent: {
            ...intent,
            state: idx === 0 ? IntentState.Acknowledged : IntentState.Terminal,
            ...(idx === 0 ? {} : { terminalOutcome: TerminalOutcome.Canceled }),
            riskDecisionId: document.deltaRisk[idx]!.evaluation.decision.decisionId,
          },
          decision: document.deltaRisk[idx]!.evaluation.decision,
          stateVersion: 2,
          updatedAt: document.createdAt,
        },
      ]),
    )
    const submits = new Map<string, MutationEvent>([[entryIntent.intentId, accepted]])

    const step = await runPrepare({
      document,
      cycle,
      policy,
      sessionDate: fx.sessionDate,
      evaluatedAt: checkAt,
      intents: records,
      submits,
      orders: [{ ...pending.order, observedAt: checkAt }],
    })

    const expectedExpiry = nextWindowAt < baseExpiry ? nextWindowAt : baseExpiry
    expect(step).toEqual({
      _tag: 'Wait',
      observedAt: checkAt,
      waitReason: 'intent-nonterminal',
      entryExpiryDueAt: expectedExpiry,
    })

    // Deadline schedules Expiry at entryExpiryDueAt (well before 30s default recoveryDelayMs).
    const deadlineAt = utcInstantFromEpochMillis(Date.parse(checkAt) + 8_000)
    const waitingResult = {
      outcome: 'RECOVERED' as const,
      action: 'WAITING' as const,
      cycle,
      observedAt: checkAt,
      waitReason: 'intent-nonterminal' as const,
      entryExpiryDueAt: deadlineAt,
    }
    const deadline = computeExecutionAdvanceDeadline(
      {
        observation: {
          result: 'SUCCESS',
          outcome: 'RECOVERED',
          recoveryAction: 'WAITING',
          waitReason: 'intent-nonterminal',
          observedAt: checkAt,
        },
        result: waitingResult,
      },
      checkAt,
      DEFAULT_DEADLINE_POLICY,
      () => undefined,
    )
    expect(deadline).toEqual({
      at: deadlineAt,
      reason: ExecutionDeadlineReason.Expiry,
    })

    // Crossing entryExpiryDueAt during a pass wakes once at now + 1.
    const crossedNow = utcInstantFromEpochMillis(Date.parse(deadlineAt) + 200)
    const crossedDeadline = computeExecutionAdvanceDeadline(
      {
        observation: {
          result: 'SUCCESS',
          outcome: 'RECOVERED',
          recoveryAction: 'WAITING',
          waitReason: 'intent-nonterminal',
          observedAt: checkAt,
        },
        result: waitingResult,
      },
      crossedNow,
      DEFAULT_DEADLINE_POLICY,
      () => undefined,
    )
    expect(crossedDeadline).toEqual({
      at: utcInstantFromEpochMillis(Date.parse(crossedNow) + 1),
      reason: ExecutionDeadlineReason.Expiry,
    })

    // Already expired when evaluated (e.g., RecoveryOnly) must NOT 1ms spin-loop.
    const alreadyExpiredResult = {
      ...waitingResult,
      observedAt: crossedNow,
    }
    const noSpinDeadline = computeExecutionAdvanceDeadline(
      {
        observation: {
          result: 'SUCCESS',
          outcome: 'RECOVERED',
          recoveryAction: 'WAITING',
          waitReason: 'intent-nonterminal',
          observedAt: crossedNow,
        },
        result: alreadyExpiredResult,
      },
      crossedNow,
      DEFAULT_DEADLINE_POLICY,
      () => undefined,
    )
    expect(noSpinDeadline).toEqual({
      at: utcInstantFromEpochMillis(Date.parse(crossedNow) + DEFAULT_DEADLINE_POLICY.recoveryDelayMs),
      reason: ExecutionDeadlineReason.UnknownMutation,
    })

    const protectionDeadline = (
      waitReason: 'PROTECTION_CANCEL_PENDING' | 'PROTECTION_PUBLICATION_PENDING',
      observedAt: string,
      maximumHoldDueAt?: string,
    ) =>
      computeExecutionAdvanceDeadline(
        {
          observation: { result: 'SUCCESS', outcome: 'RECOVERED', recoveryAction: 'WAITING', waitReason, observedAt },
          result: {
            outcome: 'RECOVERED',
            action: 'WAITING',
            cycle,
            observedAt,
            waitReason,
            ...(maximumHoldDueAt === undefined ? {} : { maximumHoldDueAt }),
          },
        },
        observedAt,
        DEFAULT_DEADLINE_POLICY,
        () => undefined,
      )
    expect(protectionDeadline('PROTECTION_CANCEL_PENDING', checkAt)).toEqual({
      at: utcInstantFromEpochMillis(Date.parse(checkAt) + 500),
      reason: ExecutionDeadlineReason.Protection,
    })
    expect(protectionDeadline('PROTECTION_PUBLICATION_PENDING', checkAt)).toEqual({
      at: utcInstantFromEpochMillis(Date.parse(checkAt) + 5_000),
      reason: ExecutionDeadlineReason.Protection,
    })
    const holdDueAt = utcInstantFromEpochMillis(Date.parse(checkAt) + 100)
    expect(protectionDeadline('PROTECTION_CANCEL_PENDING', checkAt, holdDueAt)?.at).toBe(holdDueAt)
    const closeAt = Date.parse(cycle.window.executionCloseAt)
    expect(protectionDeadline('PROTECTION_CANCEL_PENDING', utcInstantFromEpochMillis(closeAt - 200))?.at).toBe(
      cycle.window.executionCloseAt,
    )
    expect(protectionDeadline('PROTECTION_CANCEL_PENDING', cycle.window.executionCloseAt)?.at).toBe(
      utcInstantFromEpochMillis(closeAt + 5_000),
    )

    // Multi-cycle scheduler picks entryExpiryDueAt ahead of executionCloseAt.
    expect(effectiveWaitingDeadlineAt(waitingResult)).toBe(deadlineAt)

    // Controller schedule preserves nextDueAt without setting marketEligibleAt so fresh ticks still wake.
    const schedule = Result.getOrThrow(
      executionControllerSuccessorSchedule(
        {},
        {
          completedAt: checkAt,
          observation: {
            result: 'SUCCESS',
            outcome: 'RECOVERED',
            recoveryAction: 'WAITING',
            waitReason: 'intent-nonterminal',
            observedAt: checkAt,
          },
          outcome: {
            _tag: ExecutionControllerOutcome.Waiting,
            nextWakeAt: deadlineAt,
          },
        },
      ),
    )
    expect(schedule.nextDueAt).toBe(deadlineAt)
    expect(schedule.marketEligibleAt).toBeUndefined()
  })

  test('2. allowCancel decoupled from allowSubmit: CloseOnly cancels expired entry; RecoveryOnly never cancels; multi-leg isolated lookup continues past stale leg', async () => {
    const scenario = await makeTwoLegV60Scenario()
    const { fx, document, cycle, policy, planned } = scenario
    expect(planned.length).toBeGreaterThanOrEqual(2)
    const [leg1, leg2] = planned as [Intent, Intent]
    const risk1 = document.deltaRisk[0]!
    const risk2 = document.deltaRisk[1]!

    const expiredAt = utcInstantFromEpochMillis(Date.parse(risk1.evaluation.decision.expiresAt) + 1_000)
    const sub1 = acceptedSubmitFor(leg1, '11111111-1111-4111-8111-111111111111', document.createdAt)
    const sub2 = acceptedSubmitFor(leg2, '22222222-2222-4222-8222-222222222222', document.createdAt)
    const p1 = Result.getOrThrow(decidePreparedMutationIntent(leg1, sub1))
    const p2 = Result.getOrThrow(decidePreparedMutationIntent(leg2, sub2))
    if (p1._tag !== 'Pending' || p2._tag !== 'Pending') throw new Error('Expected pending legs')

    const records = new Map<string, StoredIntent>([
      [
        leg1.intentId,
        {
          intent: { ...leg1, state: IntentState.Acknowledged, riskDecisionId: risk1.evaluation.decision.decisionId },
          decision: risk1.evaluation.decision,
          stateVersion: 2,
          updatedAt: document.createdAt,
        },
      ],
      [
        leg2.intentId,
        {
          intent: { ...leg2, state: IntentState.Acknowledged, riskDecisionId: risk2.evaluation.decision.decisionId },
          decision: risk2.evaluation.decision,
          stateVersion: 2,
          updatedAt: document.createdAt,
        },
      ],
    ])
    const submits = new Map<string, MutationEvent>([
      [leg1.intentId, sub1],
      [leg2.intentId, sub2],
    ])

    // CloseOnly / post-cutoff (allowSubmit: false, allowCancel: true) MUST cancel expired open entry.
    const closeOnlyCancel = await runPrepare({
      document,
      cycle,
      policy,
      sessionDate: fx.sessionDate,
      evaluatedAt: expiredAt,
      intents: records,
      submits,
      orders: [
        { ...p1.order, observedAt: expiredAt },
        { ...p2.order, observedAt: expiredAt },
      ],
      allowSubmit: false,
      allowCancel: true,
    })
    expect(closeOnlyCancel).toEqual({
      _tag: 'Execute',
      action: 'CANCEL',
      intentId: leg1.intentId,
      observedAt: expiredAt,
    })

    // RecoveryOnly / OBSERVE (allowSubmit: false, allowCancel: false) MUST NEVER emit CANCEL.
    const recoveryOnlyWait = await runPrepare({
      document,
      cycle,
      policy,
      sessionDate: fx.sessionDate,
      evaluatedAt: expiredAt,
      intents: records,
      submits,
      orders: [
        { ...p1.order, observedAt: expiredAt },
        { ...p2.order, observedAt: expiredAt },
      ],
      allowSubmit: false,
      allowCancel: false,
    })
    expect(recoveryOnlyWait).toMatchObject({
      _tag: 'Wait',
      waitReason: 'intent-nonterminal',
    })
    expect('entryExpiryDueAt' in recoveryOnlyWait && recoveryOnlyWait.entryExpiryDueAt !== undefined).toBe(false)

    // prepareExpiredEntryCancellation: leg1 lookup fails, leg2 lookup succeeds -> MUST cancel leg2!
    const leg2BrokerOrder = makeBracketBrokerOrder(leg2, sub2.brokerOrderId!, expiredAt)
    const isolatedStep = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(expiredAt))
        return yield* prepareExpiredEntryCancellation(
          {
            accountId: document.bindings.accountId,
            authorityGenerationHash: document.bindings.authorityGenerationHash,
            mutationPhase: 'ENTRY',
          },
          cycle,
          document,
          expiredAt,
          MAX_BROKER_AGE_MS,
          2,
        )
      }).pipe(
        withFixtureIntentStore({
          read: (id) => Effect.succeed(Option.fromUndefinedOr(records.get(id))),
        }),
        withFixtureMutationStore({
          latest: (id, op) => Effect.succeed(op === MutationOperation.Submit ? submits.get(id) : undefined),
        }),
        Effect.provideService(BrokerRead, {
          ...decisionBrokerRead(() => Effect.die(new Error('unexpected broker call'))),
          orderByClientId: (clientOrderId) =>
            clientOrderId === leg1.clientOrderId
              ? Effect.fail(
                  new BrokerReadError({
                    operation: 'order-by-client-id',
                    kind: BrokerReadErrorKind.Timeout,
                    message: 'transient lookup failure on leg1',
                    retryable: true,
                  }),
                )
              : Effect.succeed({
                  value: leg2BrokerOrder,
                  evidence: {
                    requestId: 'isolated-leg2',
                    status: 200,
                    contentHash: '4'.repeat(64),
                    observedAt: expiredAt,
                  },
                }),
        }),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(isolatedStep).toMatchObject({
      _tag: 'Execute',
      action: 'CANCEL',
      intentId: leg2.intentId,
      observedAt: expiredAt,
    })
  })

  test('3. V60 PAPER post-ack drift/reversal/rollover invalidation enforces exact BigInt boundaries with zero false cancels on wide IEX stubs and preserves v50/v59', async () => {
    // P2 midday LONG fixture (minute 35 uses originating minute 35 -> P2 midday continuation)
    const p2 = await makeV60Scenario({ minute: 60 })
    const longSym = p2.decision.selectedSymbols.find((s) => !isShortExitPlan(p2.decision.exitPolicy.plans[s]!))!
    expect(longSym).toBeDefined()
    const obsQuote = p2.fx.snapshot.latestQuotes[longSym]!
    const obsMid = (obsQuote.bidPrice + obsQuote.askPrice) / 2
    const checkAt = utcInstantFromEpochMillis(Date.parse(p2.decision.decidedAt) + 1_000)

    // Cold-reloaded observation (WeakMap cache completely cold after JSON round-trip)
    const coldTarget = JSON.parse(JSON.stringify(p2.decision)) as typeof p2.decision

    // Healthy tight quote inside [-10bp, +10bp]: stays open
    const healthySource = makeLiquidationSource(
      p2.fx,
      p2.decision,
      longSym,
      checkAt,
      obsQuote.bidPrice,
      obsQuote.askPrice,
    )
    expect(
      Result.getOrThrow(jevPendingEntryBoundaryCrossed(coldTarget, longSym, checkAt, checkAt, healthySource)),
    ).toBe(false)

    // Exact +10.000bp chase passes; +10.001bp invalidates
    const chasePassMid = obsMid * 1.001
    const chaseFailMid = obsMid * 1.0010001
    const chasePassSource = makeLiquidationSource(
      p2.fx,
      p2.decision,
      longSym,
      checkAt,
      chasePassMid - 0.01,
      chasePassMid + 0.01,
    )
    const chaseFailSource = makeLiquidationSource(
      p2.fx,
      p2.decision,
      longSym,
      checkAt,
      chaseFailMid - 0.01,
      chaseFailMid + 0.01,
    )
    expect(
      Result.getOrThrow(jevPendingEntryBoundaryCrossed(coldTarget, longSym, checkAt, checkAt, chasePassSource)),
    ).toBe(false)
    expect(
      Result.getOrThrow(jevPendingEntryBoundaryCrossed(coldTarget, longSym, checkAt, checkAt, chaseFailSource)),
    ).toBe(true)

    // Exact -10.000bp reversal passes; -10.001bp invalidates (P2 midday)
    const revPassMid = obsMid * 0.999
    const revFailMid = obsMid * 0.9989999
    const revPassSource = makeLiquidationSource(
      p2.fx,
      p2.decision,
      longSym,
      checkAt,
      revPassMid - 0.01,
      revPassMid + 0.01,
    )
    const revFailSource = makeLiquidationSource(
      p2.fx,
      p2.decision,
      longSym,
      checkAt,
      revFailMid - 0.01,
      revFailMid + 0.01,
    )
    expect(
      Result.getOrThrow(jevPendingEntryBoundaryCrossed(coldTarget, longSym, checkAt, checkAt, revPassSource)),
    ).toBe(false)
    expect(
      Result.getOrThrow(jevPendingEntryBoundaryCrossed(coldTarget, longSym, checkAt, checkAt, revFailSource)),
    ).toBe(true)

    // Wide one-sided IEX stub (>15bp spread, not two-sided past stop/target) must NOT false-cancel
    const wideStubSource = makeLiquidationSource(p2.fx, p2.decision, longSym, checkAt, obsMid - 0.5, obsMid + 0.5)
    expect(
      Result.getOrThrow(jevPendingEntryBoundaryCrossed(coldTarget, longSym, checkAt, checkAt, wideStubSource)),
    ).toBe(false)

    // Signal window rollover past next completed 1m window cancels even on healthy quote
    const rangeEndMs = Date.parse(String(p2.decision.evidence.observation.manifest['rangeEndAt']))
    const rolledAt = utcInstantFromEpochMillis(jevSignalDueAtMs(rangeEndMs + jevSignalIntervalMs, p2.fx.protocol))
    const rolledSource = makeLiquidationSource(
      p2.fx,
      p2.decision,
      longSym,
      rolledAt,
      obsQuote.bidPrice,
      obsQuote.askPrice,
    )
    expect(
      Result.getOrThrow(jevPendingEntryBoundaryCrossed(coldTarget, longSym, rolledAt, rolledAt, rolledSource)),
    ).toBe(true)

    // Non-V60 protocol (v50) untouched: 12bp drift does NOT cancel legacy entries
    const legacy = nativeJevFixture()
    const legacyTarget = Result.getOrThrow(decideJevEntry(nativeJevDecisionEvidence(legacy)))
    const legacyPlan = legacyTarget.exitPolicy.plans['AAPL']!
    const legacyObservedAt = utcInstantFromEpochMillis(Date.parse(legacyTarget.decidedAt) + 1_000)
    const legacyQuery = Result.getOrThrow(
      jevPricingQuery(
        legacy.draft,
        legacy.protocol,
        legacy.snapshot.manifest.calendar,
        legacyObservedAt,
        ['AAPL'],
        IntradaySnapshotPurpose.Liquidation,
      ),
    )
    const legacyObsQuote = legacy.snapshot.latestQuotes['AAPL']!
    const legacyObsMid = (legacyObsQuote.bidPrice + legacyObsQuote.askPrice) / 2
    const legacyDriftedMid = Math.min(
      Number(legacyPlan.levels.profitLimitPriceMicros) / 1_000_000 - 0.05,
      legacyObsMid * 1.0012,
    )
    const legacyRaw = makeJevMarketTestSnapshot(
      legacy.protocol,
      { ...legacyQuery, archiveWatermarks: [] },
      { AAPL: 0.02 },
      10,
    )
    const legacySnap = streamingFixtureFromRaw(
      {
        ...legacyRaw,
        quotes: legacyRaw.quotes.map((q) => ({
          ...q,
          eventAt: legacyObservedAt,
          bidPrice: legacyDriftedMid - 0.01,
          askPrice: legacyDriftedMid + 0.01,
          bidSize: 500,
          askSize: 500,
        })),
      },
      legacyQuery,
    ).snapshot
    expect(
      Result.getOrThrow(
        jevPendingEntryBoundaryCrossed(legacyTarget, 'AAPL', legacyObservedAt, legacyObservedAt, {
          manifest: legacySnap.manifest,
          rows: Result.getOrThrow(persistIntradayRecordRows(legacySnap)),
        }),
      ),
    ).toBe(false)

    // Non-V60 v59 protocol also untouched
    const v59 = await makeV60Scenario({ minute: 60, protocolDocument: candidateJevProtocolV59Document })
    const v59Sym = v59.decision.selectedSymbols[0]!
    const v59ObsQuote = v59.fx.snapshot.latestQuotes[v59Sym]!
    const v59ObsMid = (v59ObsQuote.bidPrice + v59ObsQuote.askPrice) / 2
    const v59Short = isShortExitPlan(v59.decision.exitPolicy.plans[v59Sym]!)
    const v59CheckAt = utcInstantFromEpochMillis(Date.parse(v59.decision.decidedAt) + 1_000)
    const v59DriftMid = v59Short ? v59ObsMid * 0.9988 : v59ObsMid * 1.0012
    const v59Source = makeLiquidationSource(
      v59.fx,
      v59.decision,
      v59Sym,
      v59CheckAt,
      v59DriftMid - 0.01,
      v59DriftMid + 0.01,
    )
    expect(
      Result.getOrThrow(jevPendingEntryBoundaryCrossed(v59.decision, v59Sym, v59CheckAt, v59CheckAt, v59Source)),
    ).toBe(false)
  })

  test('4. multi-leg PARTIAL_FILL_LIMIT triggers immediate CANCEL of remaining open sibling (index 0 or 1) and reconciles cancel races cleanly', async () => {
    const scenario = await makeTwoLegV60Scenario()
    const { fx, document, cycle, policy, planned } = scenario
    expect(planned.length).toBeGreaterThanOrEqual(2)
    const [legA, legB] = planned as [Intent, Intent]
    const riskA = document.deltaRisk[0]!
    const riskB = document.deltaRisk[1]!
    const checkAt = utcInstantFromEpochMillis(Date.parse(document.createdAt) + 500)

    const subA = acceptedSubmitFor(legA, '11111111-1111-4111-8111-111111111111', document.createdAt)
    const subB = acceptedSubmitFor(legB, '22222222-2222-4222-8222-222222222222', document.createdAt)
    const pA = Result.getOrThrow(decidePreparedMutationIntent(legA, subA))
    const pB = Result.getOrThrow(decidePreparedMutationIntent(legB, subB))
    if (pA._tag !== 'Pending' || pB._tag !== 'Pending') throw new Error('Expected pending legs')

    // Leg A is already Terminal(Canceled) with partial fill (1 share) while Leg B is StableOpen unfilled.
    const partialAtoms = quantityScale.toString()
    for (const partialIndex of [0, 1] as const) {
      const partialLeg = partialIndex === 0 ? legA : legB
      const openLeg = partialIndex === 0 ? legB : legA
      const partialSub = partialIndex === 0 ? subA : subB
      const openSub = partialIndex === 0 ? subB : subA
      const partialP = partialIndex === 0 ? pA : pB
      const openP = partialIndex === 0 ? pB : pA
      const partialRisk = partialIndex === 0 ? riskA : riskB
      const openRisk = partialIndex === 0 ? riskB : riskA

      const records = new Map<string, StoredIntent>([
        [
          partialLeg.intentId,
          {
            intent: {
              ...partialLeg,
              state: IntentState.Terminal,
              terminalOutcome: TerminalOutcome.Canceled,
              riskDecisionId: partialRisk.evaluation.decision.decisionId,
            },
            decision: partialRisk.evaluation.decision,
            stateVersion: 4,
            updatedAt: checkAt,
          },
        ],
        [
          openLeg.intentId,
          {
            intent: {
              ...openLeg,
              state: IntentState.Acknowledged,
              riskDecisionId: openRisk.evaluation.decision.decisionId,
            },
            decision: openRisk.evaluation.decision,
            stateVersion: 2,
            updatedAt: document.createdAt,
          },
        ],
      ])
      const submits = new Map<string, MutationEvent>([
        [partialLeg.intentId, partialSub],
        [openLeg.intentId, openSub],
      ])
      const partialOrder: Order = {
        ...partialP.order,
        status: OrderStatus.Canceled,
        filledQuantityAtoms: partialAtoms,
        observedAt: checkAt,
      }
      const openOrder: Order = {
        ...openP.order,
        status: OrderStatus.New,
        filledQuantityAtoms: '0',
        observedAt: checkAt,
      }
      const step = await runPrepare({
        document,
        cycle,
        policy,
        sessionDate: fx.sessionDate,
        evaluatedAt: checkAt,
        intents: records,
        submits,
        orders: [partialOrder, openOrder],
        positions: [
          {
            symbol: partialLeg.symbol,
            quantityAtoms: partialLeg.side === OrderSide.Sell ? `-${partialAtoms}` : partialAtoms,
            priceMicros: partialLeg.limitPriceMicros,
          },
        ],
      })
      expect(step).toEqual({
        _tag: 'Execute',
        action: 'CANCEL',
        intentId: openLeg.intentId,
        observedAt: checkAt,
      })

      // Race 1: openLeg fills completely before cancel lands.
      const cancelEvent: MutationEvent = {
        ...openSub,
        eventId: '3'.repeat(64),
        sequence: 1,
        operation: MutationOperation.Cancel,
        eventType: MutationEventType.CancelAccepted,
        occurredAt: checkAt,
      }
      const fullFillBroker = makeBracketBrokerOrder(
        openLeg,
        openSub.brokerOrderId!,
        checkAt,
        BrokerOrderStatus.Filled,
        openLeg.quantityAtoms,
        BrokerOrderStatus.New,
      )
      const raceFull = decideRecoverySuccess(
        openLeg,
        MutationOperation.Cancel,
        cancelEvent,
        {
          value: fullFillBroker,
          evidence: { requestId: 'race-full', status: 200, contentHash: '5'.repeat(64), observedAt: checkAt },
        },
        openSub,
      )
      expect(raceFull._tag).toBe('RecoveryFound')
      if (raceFull._tag === 'RecoveryFound') {
        expect(raceFull.terminalOutcome).toBe(TerminalOutcome.Filled)
      }

      // Race 2: openLeg partially fills before cancel lands -> PARTIAL_FILL_LIMIT exact shares.
      const partialFillBroker = makeBracketBrokerOrder(
        openLeg,
        openSub.brokerOrderId!,
        checkAt,
        BrokerOrderStatus.Canceled,
        partialAtoms,
        BrokerOrderStatus.Canceled,
      )
      const racePartial = decideRecoverySuccess(
        openLeg,
        MutationOperation.Cancel,
        cancelEvent,
        {
          value: partialFillBroker,
          evidence: { requestId: 'race-partial', status: 200, contentHash: '6'.repeat(64), observedAt: checkAt },
        },
        openSub,
      )
      expect(racePartial._tag).toBe('RecoveryFound')
      if (racePartial._tag === 'RecoveryFound') {
        expect(racePartial.terminalOutcome).toBe(TerminalOutcome.Canceled)
      }
      const disposition = decideExecutionIntentTerminalDisposition({
        phase: 'ENTRY',
        intent: { ...openLeg, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Canceled },
        acceptedBrokerOrderId: openSub.brokerOrderId!,
        orders: [{ ...openOrder, status: OrderStatus.Canceled, filledQuantityAtoms: partialAtoms }],
      })
      expect(disposition).toBe('PARTIAL_FILL_LIMIT')
    }
  })

  test('5. deterministic causal comparison: cancels late/reversed/rolled resting orders while keeping valid fills', async () => {
    const p2 = await makeV60Scenario({ minute: 60 })
    const longSym = p2.decision.selectedSymbols.find((s) => !isShortExitPlan(p2.decision.exitPolicy.plans[s]!))!
    const obsQuote = p2.fx.snapshot.latestQuotes[longSym]!
    const obsMid = (obsQuote.bidPrice + obsQuote.askPrice) / 2
    const rangeEndMs = Date.parse(String(p2.decision.evidence.observation.manifest['rangeEndAt']))
    const withinWindowAt = utcInstantFromEpochMillis(Date.parse(p2.decision.decidedAt) + 2_000)
    const rolledAt = utcInstantFromEpochMillis(jevSignalDueAtMs(rangeEndMs + jevSignalIntervalMs, p2.fx.protocol))

    // Each trajectory represents a post-ack resting entry with realized return after 100ms slippage + fees (bps).
    const cases = [
      {
        name: 'valid-in-window-control',
        at: withinWindowAt,
        mid: obsMid * 1.0002,
        afterCostReturnBps: +25,
        shouldCancel: false,
      },
      {
        name: 'adverse-chased-past-10bp',
        at: withinWindowAt,
        mid: obsMid * 1.0012,
        afterCostReturnBps: -18,
        shouldCancel: true,
      },
      {
        name: 'adverse-reversed-past-10bp',
        at: withinWindowAt,
        mid: obsMid * 0.9988,
        afterCostReturnBps: -31,
        shouldCancel: true,
      },
      { name: 'stale-minute-rollover', at: rolledAt, mid: obsMid, afterCostReturnBps: -22, shouldCancel: true },
    ] as const

    let beforeBps = 0
    let afterBps = 0
    for (const c of cases) {
      const source = makeLiquidationSource(p2.fx, p2.decision, longSym, c.at, c.mid - 0.01, c.mid + 0.01)
      const invalidated = Result.getOrThrow(jevPendingEntryBoundaryCrossed(p2.decision, longSym, c.at, c.at, source))
      expect(invalidated).toBe(c.shouldCancel)
      beforeBps += c.afterCostReturnBps
      afterBps += invalidated ? 0 : c.afterCostReturnBps
    }
    expect(beforeBps).toBe(-46)
    expect(afterBps).toBe(25)
  })
})
