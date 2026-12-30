import { describe, expect, test } from 'bun:test'
import { Effect, Option, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { orderRequestBody } from '../broker/alpaca-mutations/decisions'
import {
  BrokerMutation,
  BrokerMutationError,
  MutationFailure,
  MutationOperation,
} from '../broker/alpaca-mutations/model'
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
import { makeExecutionCycleClosure } from '../db/execution-cycle-closure'
import {
  DiscrepancyKind,
  IntentState,
  MutationOutcome,
  OrderSide,
  OrderStatus,
  OrderType,
  ReconciliationStatus,
  TerminalOutcome,
  TimeInForce,
  intentPlanSchemaVersion,
  isBracketProtection,
  isOcoProtection,
  type Intent,
  type Order,
  type Position,
} from '../execution/contracts'
import { CycleRunnerError } from '../cycle/runner/model'
import { ExecutionFailure, cancel as coordinatorCancel, recover as coordinatorRecover } from '../execution/coordinator'
import {
  IntentStoreError,
  planExecutionIntent,
  type StoredIntent,
  type IntentStoreService,
} from '../execution/intents/domain'
import { legacyCycleClosureSchemaVersion } from '../execution/legacy-wire'
import { MutationEventType, type MutationEvent } from '../execution/mutations/model'
import { WriterFence } from '../execution/writer-fence'
import { canonicalHashV1Result } from '../hash'
import { JevExitReason } from '../jev/exit'
import { decodeJevPortfolio, JevPositionStore, JevPurpose } from '../jev/portfolio'
import type { IntradayMarketDataService } from '../market-data/intraday/model'
import { quantityScale } from '../quantity'
import type { ReconciliationPassResult } from '../reconciler'
import { reconciledStateHash } from '../reconciliation/broker-model'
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
import { buildJevV7Fixture } from './jev-v7-protection.test-support'
import { sandboxExecutionProgram } from './observe-composition-harness.test-support'
import type { CycleWaitReason } from '../cycle/runner/readiness'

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

const after = (at: string, ms: number) => utcInstantFromEpochMillis(Date.parse(at) + ms)
const shares = (count: number) => BigInt(count) * quantityScale

type Request = Parameters<typeof advancePositionProtection>[0]
type ProtectionContext = Pick<Request, 'cycle' | 'document' | 'policy' | 'protocol'> & {
  readonly marketData?: IntradayMarketDataService
}
type JevFixture = Awaited<ReturnType<typeof buildJevV7Fixture>>
type Observation = {
  readonly at: string
  readonly reconciliation: ReconciliationPassResult
  readonly protective: readonly StoredIntent[]
  readonly closeDue?: boolean
  readonly recoveryOnly?: boolean
  readonly read?: IntentStoreService['read']
  readonly submissions?: readonly MutationEvent[] | undefined
  readonly committedClosure?: Request['committedClosure']
  readonly portfolio?: () => ReturnType<JevFixture['makePortfolio']>
  readonly commits?: Intent[]
  readonly cancels?: string[]
  readonly cancelLeg?: string
  readonly cancelError?: BrokerMutationError
}

// Exercise the production interpreter under a test clock. A write without an explicit recorder fails the test.
const observe = (fx: ProtectionContext, options: Observation) => {
  const { at, protective, reconciliation, submissions, portfolio, commits, cancels, committedClosure } = options
  const { cycle, document, policy, protocol } = fx
  const authorityGenerationHash = document.bindings.authorityGenerationHash
  const capability: Request['capability'] = options.recoveryOnly
    ? { _tag: 'RecoveryOnly' }
    : {
        _tag: 'Mutation',
        executionProgram: {
          ...sandboxExecutionProgram(authorityGenerationHash),
          cancelProtectionOrder: (intentId, brokerOrderId) =>
            Effect.gen(function* () {
              if (!cancels) throw new Error('unexpected protection cancellation')
              cancels.push(`${intentId}:${brokerOrderId}`)
              if (options.cancelError !== undefined) return yield* options.cancelError
              return {
                _tag: 'Accepted' as const,
                phase: 'Fresh' as const,
                receipt: {
                  command: {
                    intentId,
                    brokerOrderId: options.cancelLeg ?? brokerOrderId,
                    accountId: cycle.identity.accountId,
                    requestedAt: at,
                  },
                  requestHash: 'f'.repeat(64),
                  evidence: { requestId: 'cancel', status: 204, contentHash: 'c'.repeat(64), observedAt: at },
                },
              }
            }),
        },
      }
  return Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(at))
    return yield* advancePositionProtection({
      input: {
        accountId: cycle.identity.accountId,
        authorityGenerationHash,
        reconciliationIntervalMs: 30_000,
        reconciliationPassTimeoutMs: 30_000,
        strategy: fixtureRuntime,
        ...(fx.marketData === undefined ? {} : { intradayMarketData: fx.marketData }),
      },
      cycle,
      document,
      policy,
      protocol,
      reconciliation,
      capability,
      closeDue: options.closeDue ?? false,
      closeExpiresAt: cycle.window.executionCloseAt,
      ...(committedClosure === undefined ? {} : { committedClosure }),
    })
  }).pipe(
    withFixtureIntentStore({
      read:
        options.read ??
        ((id) => Effect.succeed(Option.fromUndefinedOr(protective.find((r) => r.intent.intentId === id)))),
      protectionForCycle: () => Effect.succeed(protective),
      commitClosing: (planned, risk) =>
        Effect.sync(() => {
          if (!commits) throw new Error('unexpected protection commit')
          commits.push(planned)
          return {
            record: {
              intent: { ...planned, state: IntentState.Approved, riskDecisionId: risk.decisionId },
              decision: risk,
              stateVersion: 1,
              updatedAt: at,
            },
            deduplicated: false,
          }
        }),
    }),
    withFixtureMutationStore({
      latest: (id, op) => Effect.succeed(submissions?.find((event) => event.operation === op && event.intentId === id)),
    }),
    Effect.provideService(JevPositionStore, {
      read: portfolio === undefined ? unexpected : () => Effect.sync(portfolio),
    }),
    Effect.provide(TestClock.layer()),
  )
}
const run = (fx: ProtectionContext, options: Observation) => Effect.runPromise(observe(fx, options))
const wait = (observedAt: string, waitReason: CycleWaitReason) =>
  ({ _tag: 'Step', step: { _tag: 'Wait', observedAt, waitReason } }) as const
const recovered = (observedAt: string, intent: Intent) =>
  ({
    _tag: 'Step',
    step: { _tag: 'Execute', action: 'RECOVER_SUBMIT', intentId: intent.intentId, observedAt },
  }) as const
const submitted = (fx: JevFixture, intent: Intent, observedAt = fx.baseAt) =>
  ({
    _tag: 'Step',
    step: {
      _tag: 'Execute',
      action: 'SUBMIT',
      intentId: intent.intentId,
      observedAt,
      submitExpiresAt: fx.cycle.window.executionCloseAt,
    },
  }) as const
const expectCancellation = (result: Awaited<ReturnType<typeof run>>, calls: string[], order: Order, at: string) => {
  expect(calls).toEqual([`${order.intentId}:${order.brokerOrderId}`])
  expect(result).toMatchObject({
    _tag: 'PostMutationReconciliation',
    observedAt: at,
    logContext: { intentId: order.intentId, mutationAction: 'CANCEL', mutationPhase: 'CLOSE' },
  })
}

const jevFixture = async (totalShares: number, filledShares: number, short = false) => {
  const fx = await buildJevV7Fixture({
    accountId: short ? 'prot-rec-short-acct' : 'prot-rec-long-acct',
    symbol: short ? 'INTC' : 'NFLX',
    short,
    totalShares,
    partialShares: shares(filledShares),
  })
  const terminalEntry: StoredIntent = {
    intent: {
      ...fx.entryIntent,
      state: IntentState.Terminal,
      terminalOutcome: filledShares === totalShares ? TerminalOutcome.Filled : TerminalOutcome.Canceled,
    },
    decision: fx.entryDecision,
    stateVersion: 4,
    updatedAt: fx.baseAt,
  }
  return {
    ...fx,
    terminalEntry,
    protocol: fx.native.protocol,
    marketData: fx.makeMarketData(fx.entryMid - 0.01, fx.entryMid + 0.01),
  }
}

const storedOco = (fx: JevFixture, intent: Intent, expiresAt?: string): StoredIntent => ({
  intent: intent.state === IntentState.Terminal ? { ...intent, terminalOutcome: TerminalOutcome.Canceled } : intent,
  ...(expiresAt === undefined ? {} : { decision: { ...fx.entryDecision, intentId: intent.intentId, expiresAt } }),
  stateVersion: intent.state === IntentState.Terminal ? 4 : intent.state === IntentState.Approved ? 1 : 2,
  updatedAt: intent.createdAt,
})

const ocoOrders = (
  intent: Intent,
  id: string,
  observedAt: string,
  options: {
    readonly filled?: bigint
    readonly status?: OrderStatus
    readonly stopStatus?: OrderStatus
  } = {},
): [Order, Order] => {
  if (!isOcoProtection(intent.protection)) throw new Error('Expected OCO')
  const { profitLimitPriceMicros, stopLimitPriceMicros, stopPriceMicros } = intent.protection
  const profit: Order = {
    schemaVersion: 'bayn.order.v3',
    accountId: intent.accountId,
    brokerOrderId: `${id}-tp`,
    clientOrderId: intent.clientOrderId,
    intentId: intent.intentId,
    symbol: intent.symbol,
    side: intent.side,
    orderType: OrderType.Limit,
    timeInForce: TimeInForce.Day,
    quantityAtoms: intent.quantityAtoms,
    filledQuantityAtoms: (options.filled ?? 0n).toString(),
    limitPriceMicros: profitLimitPriceMicros,
    status: options.status ?? OrderStatus.New,
    observedAt,
  }
  return [
    profit,
    {
      ...profit,
      brokerOrderId: `${id}-sl`,
      clientOrderId: `${intent.clientOrderId}-sl`,
      parentBrokerOrderId: profit.brokerOrderId,
      orderType: OrderType.StopLimit,
      stopPriceMicros,
      limitPriceMicros: stopLimitPriceMicros,
      filledQuantityAtoms: '0',
      status:
        options.stopStatus ?? (options.status === OrderStatus.Canceled ? OrderStatus.Canceled : OrderStatus.Pending),
    },
  ]
}

const rawOco = ([profit, stop]: [Order, Order], status: BrokerOrderStatus): BrokerOrder => {
  const base = {
    accountId: profit.accountId,
    assetId: '30000000-0000-4000-8000-000000000001',
    assetClass: AssetClass.UsEquity,
    symbol: profit.symbol,
    side: profit.side === OrderSide.Sell ? BrokerOrderSide.Sell : BrokerOrderSide.Buy,
    timeInForce: BrokerTimeInForce.Day,
    quantityAtoms: profit.quantityAtoms!,
    filledQuantityAtoms: '0',
    extendedHours: false,
    createdAt: profit.observedAt,
    updatedAt: profit.observedAt,
    observedAt: profit.observedAt,
  } as const
  return {
    ...base,
    brokerOrderId: profit.brokerOrderId,
    clientOrderId: profit.clientOrderId!,
    orderType: BrokerOrderType.Limit,
    orderClass: OrderClass.OneCancelsOther,
    limitPriceMicros: profit.limitPriceMicros!,
    status,
    legs: [
      {
        ...base,
        brokerOrderId: stop.brokerOrderId,
        clientOrderId: stop.clientOrderId!,
        parentBrokerOrderId: profit.brokerOrderId,
        orderType: BrokerOrderType.StopLimit,
        orderClass: OrderClass.Simple,
        stopPriceMicros: stop.stopPriceMicros!,
        limitPriceMicros: stop.limitPriceMicros!,
        status: BrokerOrderStatus.Held,
      },
    ],
  }
}
const rawGroup = (intent: Intent, value: BrokerOrder) => [
  {
    intentId: intent.intentId,
    symbol: intent.symbol,
    quantityAtoms: intent.quantityAtoms,
    protection: intent.protection!,
    parent: {
      value,
      evidence: {
        requestId: 'raw-oco-req',
        status: 200,
        contentHash: Result.getOrThrow(canonicalHashV1Result(value)),
        observedAt: value.observedAt,
      },
    },
  },
]

const alphaFixture = async (accountId: string, untilClose = 60_000) => {
  const raw = await nativeAlphaDecisionFixture({ accountId })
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
  const entryA = bracketEntries[0]!
  const t1 = after(cycle.window.executionCloseAt, -untilClose)
  const filledA: StoredIntent = {
    intent: { ...entryA.intent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Filled },
    decision: entryA.riskBinding.evaluation.decision,
    stateVersion: 4,
    updatedAt: t1,
  }
  const shortA = entryA.intent.side === OrderSide.Sell
  const qtyA = BigInt(entryA.intent.quantityAtoms)
  const protA = entryA.intent.protection
  if (!isBracketProtection(protA)) throw new Error('Expected bracket protection')
  const exitSideA = shortA ? OrderSide.Buy : OrderSide.Sell
  const context = { cycle, document: raw.document, protocol: raw.policy.sharedProtocol, policy: raw.riskPolicy }
  const reconciliation = (
    at: string,
    quantity: bigint,
    observedOrders: Order[],
    unknown?: { intentId?: string },
  ): ReconciliationPassResult => {
    const signed = shortA ? -quantity : quantity
    const averageEntryPriceMicros = entryA.intent.limitPriceMicros
    const value = ((signed * BigInt(averageEntryPriceMicros)) / quantityScale).toString()
    const position: Position = {
      schemaVersion: 'bayn.position.v2',
      accountId,
      symbol: entryA.intent.symbol,
      quantityAtoms: signed.toString(),
      averageEntryPriceMicros,
      costBasisMicros: value,
      marketPriceMicros: averageEntryPriceMicros,
      marketValueMicros: value,
      unrealizedPnlMicros: '0',
      observedAt: at,
    }
    const base = raw.reconciliation
    const snapshot = {
      account: { ...base.brokerState.account, observedAt: at },
      positions: [position],
      positionsObservedAt: at,
      orders: observedOrders.toSorted((a, b) => a.brokerOrderId.localeCompare(b.brokerOrderId)),
      ordersObservedAt: at,
      accountingHash: base.brokerState.accountingHash,
    }
    const expectedHash = Result.getOrThrow(reconciledStateHash(snapshot))
    const status = unknown ? ReconciliationStatus.Discrepancy : ReconciliationStatus.Exact
    const receipt = {
      expectedHash,
      observedHash: unknown?.intentId ? 'f'.repeat(64) : expectedHash,
      reconciledAt: at,
      status,
      discrepancies: unknown?.intentId
        ? [
            {
              discrepancyId: '1'.repeat(64),
              kind: DiscrepancyKind.Mutation,
              identity: unknown.intentId,
              expected: 'settled',
              observed: 'unknown',
              evidenceHash: 'e'.repeat(64),
              firstObservedAt: at,
              lastObservedAt: at,
            },
          ]
        : [],
    }
    return {
      ...base,
      brokerState: {
        ...base.brokerState,
        ...snapshot,
        unknownOrderCount: 0,
        reconciliation: { ...base.brokerState.reconciliation, ...receipt },
      },
      report: {
        ...base.report,
        reconciliation: { ...base.report.reconciliation, ...receipt },
        metrics: { ...base.report.metrics, accountingExact: true },
      },
      riskContext: { ...base.riskContext, unknownMutationCount: unknown ? 1 : 0 },
    }
  }
  return { raw, cycle, context, t1, entryA, bracketEntries, filledA, shortA, qtyA, protA, exitSideA, reconciliation }
}

const alphaResidual = async (accountId: string, untilClose = 60_000) => {
  const fx = await alphaFixture(accountId, untilClose)
  const { raw, cycle, t1, entryA, shortA, exitSideA, protA, qtyA: totalA } = fx
  const residualA = totalA - quantityScale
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
  const ocoRecord: StoredIntent = { intent: ocoIntent, stateVersion: 4, updatedAt: t1 }
  const [partialOcoParent, canceledOcoStop] = ocoOrders(ocoIntent, 'oco-residual', t1, {
    filled: quantityScale,
    status: OrderStatus.Canceled,
  })
  const targetPlan = raw.document.targetPlan
  if (targetPlan.status !== TargetPlanStatus.Planned) throw new Error('Expected planned entry')
  const document: ExecutionDecisionDocument = {
    ...raw.document,
    orderedIntentIds: [entryA.intent.intentId],
    targetPlan: { ...targetPlan, targets: [entryA.target], intentTargets: [entryA.targetIntent] },
    deltaRisk: [entryA.riskBinding],
  }
  const closure = (closing: ExecutionDecisionDocument = raw.document) =>
    Effect.succeed(
      Result.getOrThrow(
        makeExecutionCycleClosure({
          schemaVersion: legacyCycleClosureSchemaVersion,
          cycleId: cycle.identity.cycleId,
          entryDecisionHash: raw.document.contentHash,
          document: {
            ...closing,
            createdAt: t1,
            submissionCutoffAt: cycle.window.executionCloseAt,
            expiresAt: cycle.window.executionCloseAt,
          },
          createdAt: t1,
          expiresAt: cycle.window.executionCloseAt,
        }),
      ),
    )
  return {
    ...fx,
    context: { ...fx.context, document },
    residualA,
    ocoIntent,
    ocoRecord,
    partialOcoParent,
    canceledOcoStop,
    closure,
  }
}

describe('protective exit and flat-at-close recovery', () => {
  test('only a fresh cancellation of the exact held bracket retains its initial trigger', async () => {
    const fx = await jevFixture(100, 100)
    const qty = shares(100)
    const at = utcInstantFromEpochMillis(Date.parse(fx.entryAt) + fx.plan.levels.maximumHoldingMinutes * 60_000)
    const entry = fx.makeEntryOrder(at, OrderStatus.Filled, qty)
    const children = ocoOrders(
      fx.makeOcoIntent(qty, IntentState.Acknowledged, 'protect', fx.entryIntent.intentId),
      'protect',
      at,
    ).map((o) => ({ ...o, parentBrokerOrderId: entry.brokerOrderId }))
    const reconciliation = fx.makeRecon(at, [fx.makePosition(at)], [entry, ...children])
    const cancels: string[] = []
    const portfolio = Result.getOrThrow(
      decodeJevPortfolio({
        ...fx.makePortfolio(fx.makeRecon(at, [fx.makePosition(at)], [entry]), qty),
        brokerState: reconciliation.brokerState,
        protectionIntentIds: [fx.entryIntent.intentId],
      }),
    )
    if (portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected held position')
    const options = { at, reconciliation, protective: [fx.terminalEntry], cancels, portfolio: () => portfolio }
    const result = await run(fx, options)
    expect(result).toMatchObject({
      _tag: 'PostMutationReconciliation',
      protectionReleaseCycleId: fx.cycle.identity.cycleId,
      protectionExitOrigin: {
        strategyProtocolHash: fx.cycle.identity.strategyProtocolHash,
        entryDecisionHash: fx.document.contentHash,
        entryId: fx.entryIntent.intentId,
        parentId: entry.brokerOrderId,
        brokerOrderId: 'protect-tp',
        symbol: entry.symbol,
        reason: JevExitReason.MaximumHold,
        observedAt: at,
        requestedAt: at,
        acceptedAt: at,
      },
    })
    const mismatch = await run(fx, { ...options, cancelLeg: 'other-leg' })
    expect(mismatch._tag).toBe('PostMutationReconciliation')
    expect(mismatch).not.toHaveProperty('protectionExitOrigin')
    expect(cancels).toEqual(Array(2).fill(`${fx.entryIntent.intentId}:protect-tp`))
  })

  test('Failure 1: terminal Acknowledged protection order respects consistencyDelayMs before RECOVER_SUBMIT', async () => {
    const fx = await jevFixture(200, 100)
    const partialAtoms = shares(100)
    const ackOcoIntent = fx.makeOcoIntent(partialAtoms, IntentState.Acknowledged, 'nflx-term-oco', '9'.repeat(64))
    const ackOco: StoredIntent = {
      intent: ackOcoIntent,
      stateVersion: 2,
      updatedAt: fx.baseAt,
    }
    const submitEvent = submitAcceptedEvent(ackOcoIntent, 'oco-broker-term-1', fx.baseAt, 5_000)
    const earlyAt = utcInstantFromEpochMillis(Date.parse(fx.baseAt) + 1_000)
    const dueAt = utcInstantFromEpochMillis(Date.parse(fx.baseAt) + 5_000)
    const [profit] = ocoOrders(ackOcoIntent, 'oco-broker-term', earlyAt, {
      status: OrderStatus.Filled,
      filled: partialAtoms,
    })
    const runAt = (at: string, submit?: MutationEvent) => {
      const reconciliation = fx.makeRecon(
        at,
        [],
        [fx.makeEntryOrder(at, OrderStatus.Canceled, partialAtoms), { ...profit, brokerOrderId: 'oco-broker-term-1' }],
      )
      return run(fx, {
        at,
        reconciliation,
        protective: [fx.terminalEntry, ackOco],
        submissions: submit ? [submit] : [],
        portfolio: () => fx.makePortfolio(reconciliation, partialAtoms),
      })
    }
    // First prove the real coordinator boundary rejects a premature recovery at T0 + 1000ms.
    const prematureCoordinator = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(earlyAt))
        return yield* Effect.result(coordinatorRecover(ackOcoIntent.intentId, MutationOperation.Submit))
      }).pipe(
        withFixtureIntentStore({ read: () => Effect.succeed(Option.some(ackOco)) }),
        withFixtureMutationStore({
          latest: (_id: string, op: MutationOperation) =>
            Effect.succeed(op === MutationOperation.Submit ? submitEvent : undefined),
        }),
        Effect.provideService(BrokerRead, { orderByClientId: unexpected } as never),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(Result.isFailure(prematureCoordinator)).toBe(true)
    if (Result.isFailure(prematureCoordinator)) {
      expect(prematureCoordinator.failure.failure).toBe(ExecutionFailure.RecoveryTooEarly)
    }
    for (const at of [earlyAt, after(dueAt, -1)]) {
      expect(await runAt(at, submitEvent)).toEqual(wait(at, 'PROTECTION_RECOVERY_BACKOFF'))
    }
    expect(await runAt(earlyAt)).toEqual(wait(earlyAt, 'PROTECTION_AWAITING_RECONCILIATION'))
    expect(await runAt(dueAt, submitEvent)).toEqual(recovered(dueAt, ackOcoIntent))
  })

  test('Failure 2: untouched Approved entry in workingEntries never emits invalid CANCEL and allows sibling close', async () => {
    const { context, cycle, entryA, bracketEntries, t1, filledA, exitSideA, qtyA, protA, reconciliation } =
      await alphaFixture('prot-rec-multi-sym-acct')
    expect(bracketEntries.length).toBeGreaterThanOrEqual(2)
    const entryB = bracketEntries[1]!
    const untouchedApprovedB: StoredIntent = {
      intent: { ...entryB.intent, state: IntentState.Approved },
      decision: entryB.riskBinding.evaluation.decision,
      stateVersion: 1,
      updatedAt: t1,
    }

    // Prove the real coordinator cancel boundary rejects canceling an untouched Approved entry.
    const invalidCancel = await Effect.runPromise(
      Effect.result(coordinatorCancel(entryB.intent.intentId, 1_000)).pipe(
        withFixtureIntentStore({ read: () => Effect.succeed(Option.some(untouchedApprovedB)) }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        Effect.provideService(BrokerMutation, { cancel: unexpected } as never),
        Effect.provideService(WriterFence, { transaction: <A, E, R>(eff: Effect.Effect<A, E, R>) => eff } as never),
      ),
    )
    expect(Result.isFailure(invalidCancel)).toBe(true)
    if (Result.isFailure(invalidCancel)) {
      expect(invalidCancel.failure.failure).toBe(ExecutionFailure.InvalidState)
    }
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
    const recon = reconciliation(t1, qtyA, [openProfitA, openStopA])
    const cancels: string[] = []
    const runClose = (record: StoredIntent, submit?: MutationEvent, recoveryOnly = false) =>
      run(context, {
        at: t1,
        reconciliation: recon,
        protective: [filledA],
        closeDue: true,
        submissions: submit ? [submit] : [],
        cancels,
        recoveryOnly,
        read: (id) => Effect.succeed(Option.fromUndefinedOr([filledA, record].find((r) => r.intent.intentId === id))),
      })
    expectCancellation(await runClose(untouchedApprovedB), cancels, openProfitA, t1)
    const unknown = { ...untouchedApprovedB, intent: { ...untouchedApprovedB.intent, state: IntentState.Unknown } }
    expect(await runClose(unknown, submitUnknownEvent(unknown.intent, after(t1, -1000)))).toEqual(
      wait(t1, 'PROTECTION_RECOVERY_BACKOFF'),
    )
    expect(await runClose(unknown, submitUnknownEvent(unknown.intent, after(t1, -10_000)))).toEqual(
      recovered(t1, unknown.intent),
    )
    const ack = { ...untouchedApprovedB, intent: { ...untouchedApprovedB.intent, state: IntentState.Acknowledged } }
    expect(await runClose(ack, submitAcceptedEvent(ack.intent, 'entry-b-broker', after(t1, -10_000)), true)).toEqual(
      wait(t1, 'PROTECTION_RECOVERY_ONLY'),
    )
    expect(cancels).toHaveLength(1)
  })

  test('Failure 3: stale/duplicate Approved protection intents are skipped and exact intent submits with close lease', async () => {
    const fx = await jevFixture(200, 60)
    const { baseAt: at, terminalEntry } = fx
    const qty = shares(60)
    const expiry = after(at, 120_000)
    const stale = storedOco(
      fx,
      fx.makeOcoIntent(shares(100), IntentState.Approved, 'nflx-stale-100', '7'.repeat(64)),
      expiry,
    )
    const exact = storedOco(fx, fx.makeOcoIntent(qty, IntentState.Approved, 'nflx-exact-60', '6'.repeat(64)), expiry)
    const base = {
      closeDue: false,
      observedAt: at,
      closeExpiresAt: fx.cycle.window.executionCloseAt,
      decisionExpiresAt: expiry,
      recoveryOnly: false,
      expectedExposureAtoms: qty,
      intentQuantityAtoms: qty,
      hasOpenSymbolExitOrder: false,
    }
    for (const [changes, reason] of [
      [{ intentQuantityAtoms: shares(100) }, 'exposure-mismatch'],
      [{ intentQuantityAtoms: shares(100), expectedExposureAtoms: 0n }, 'exposure-mismatch'],
      [{ hasOpenSymbolExitOrder: true }, 'open-exit-exists'],
      [{ decisionExpiresAt: at }, 'decision-expired'],
    ] as const) {
      expect(classifyApprovedProtectionIntent({ ...base, ...changes })).toEqual({ _tag: 'Skip', reason })
    }

    const flat = fx.makeRecon(at, [], [fx.makeEntryOrder(at, OrderStatus.Canceled, 0n)])
    expect(await run(fx, { at, reconciliation: flat, protective: [terminalEntry, stale] })).toEqual({
      _tag: 'Step',
      step: { _tag: 'Complete', observedAt: at },
    })

    const entry = fx.makeEntryOrder(at, OrderStatus.Canceled, qty)
    const position = fx.makePosition(at, qty)
    const reconciliation = fx.makeRecon(at, [position], [entry])
    const portfolio = () => fx.makePortfolio(reconciliation, qty)
    const commits: Intent[] = []
    const rearmed = await run(fx, { at, reconciliation, protective: [terminalEntry, stale], portfolio, commits })
    expect(commits).toHaveLength(1)
    expect(commits[0]?.quantityAtoms).toBe(qty.toString())
    expect(commits[0]?.intentId).not.toBe(stale.intent.intentId)
    expect(rearmed).toEqual(submitted(fx, commits[0]!))
    expect(await run(fx, { at, reconciliation, protective: [terminalEntry, exact], portfolio })).toEqual(
      submitted(fx, exact.intent),
    )

    const existing = fx.makeOcoIntent(qty, IntentState.Acknowledged, 'existing-exit-client-1', '5'.repeat(64))
    const open = fx.makeRecon(
      at,
      [position],
      [entry, ...ocoOrders(existing, 'existing-exit', at, { stopStatus: OrderStatus.New })],
    )
    const result = await run(fx, {
      at,
      reconciliation: open,
      protective: [terminalEntry, storedOco(fx, existing), exact],
      portfolio,
    })
    expect(result).toMatchObject(wait(at, 'JEV_POSITION_HELD'))
  })

  test('Failure 4A: OCO partial take-profit fill enforces canReconcileExit lag protection and arms exact residual', async () => {
    const fx = await jevFixture(100, 100)
    const at = fx.baseAt
    const oco = fx.makeOcoIntent(shares(100), IntentState.Terminal, 'nflx-oco-partial-tp', '8'.repeat(64))
    const [profit, stop] = ocoOrders(oco, 'oco', at, { filled: shares(40), status: OrderStatus.Canceled })
    expect(isPartialTarget(profit)).toBe(false)
    expect(isPartialTarget(profit, true)).toBe(true)
    const commits: Intent[] = []
    const rearm = (inventory: number, disposed: number) => {
      const reconciliation = fx.makeRecon(
        at,
        [fx.makePosition(at, shares(inventory))],
        [fx.makeEntryOrder(at, OrderStatus.Filled, shares(100)), profit, stop],
      )
      return run(fx, {
        at,
        reconciliation,
        protective: [fx.terminalEntry, storedOco(fx, oco, at)],
        commits,
        portfolio: () => fx.makePortfolio(reconciliation, shares(100), shares(disposed)),
      })
    }
    expect(await rearm(100, 0)).toEqual(wait(at, 'PROTECTION_AWAITING_RECONCILIATION'))
    expect(commits).toHaveLength(0)
    const settled = await rearm(60, 40)
    expect(commits).toHaveLength(1)
    expect(commits[0]).toMatchObject({
      quantityAtoms: shares(60).toString(),
      side: OrderSide.Sell,
      protection: { _tag: 'Oco' },
    })
    expect(settled).toEqual(submitted(fx, commits[0]!))
  })

  const sequences = [
    'single',
    'replacement-stop',
    'replacement-target',
    'overlap',
    'unplanned-fill',
    'reversed-time',
  ] as const
  test.each([...sequences])('recovers interrupted closes only for a verified %s sequence', async (scenario) => {
    const fx = await alphaResidual('prot-rec-oco-residual-acct')
    const { raw, cycle, entryA, ocoIntent, t1, exitSideA, shortA, partialOcoParent, canceledOcoStop } = fx
    const at = after(t1, 7_000)
    const protective = [fx.filledA, fx.ocoRecord]
    const orders = [partialOcoParent, canceledOcoStop]
    const residualA = scenario === 'single' ? fx.residualA : fx.residualA - quantityScale
    if (scenario !== 'single') {
      const size = scenario === 'overlap' ? fx.qtyA : fx.residualA
      const next: Intent = {
        ...ocoIntent,
        intentId: '5'.repeat(64),
        clientOrderId: 'replacement-oco',
        createdAt: scenario === 'reversed-time' ? after(ocoIntent.createdAt, -1) : after(t1, -30_000),
        quantityAtoms: size.toString(),
        notionalLimitMicros: ((size * BigInt(ocoIntent.limitPriceMicros)) / quantityScale).toString(),
      }
      protective.push({ ...fx.ocoRecord, intent: next })
      const [profit, stop] = ocoOrders(next, 'replacement', t1, { status: OrderStatus.Canceled })
      if (scenario === 'replacement-target')
        orders.push({ ...profit, filledQuantityAtoms: quantityScale.toString() }, stop)
      else orders.push(profit, { ...stop, filledQuantityAtoms: quantityScale.toString() })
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
            decision: {
              ...entryA.riskBinding.evaluation.decision,
              intentId: closeIntent.intentId,
              expiresAt: cycle.window.executionCloseAt,
            },
          },
        },
      ],
      plannerInput: {
        ...plannerInputBase,
        brokerState: {
          ...raw.reconciliation.brokerState,
          orders: scenario === 'unplanned-fill' ? orders.slice(2) : orders,
        },
      },
    }
    const closeRecord: StoredIntent = {
      intent: closeIntent,
      decision: closeDoc.deltaRisk[0]!.evaluation.decision,
      stateVersion: 2,
      updatedAt: t1,
    }
    const byId = new Map([...protective, closeRecord].map((r) => [r.intent.intentId, r]))
    const result = await run(fx.context, {
      at,
      reconciliation: fx.reconciliation(
        at,
        residualA,
        orders.map((o) => ({ ...o, observedAt: at })),
        {
          intentId: closeIntent.intentId,
        },
      ),
      protective,
      closeDue: true,
      committedClosure: fx.closure(closeDoc),
      read: (id) => Effect.succeed(Option.fromUndefinedOr(byId.get(id))),
      submissions: [submitUnknownEvent(closeIntent, after(t1, 1_000))],
    })
    expect(result).toEqual(
      scenario === 'overlap' || scenario === 'unplanned-fill' || scenario === 'reversed-time'
        ? wait(at, 'PROTECTION_AWAITING_RECONCILIATION')
        : recovered(at, closeIntent),
    )
  })

  test('Failure 4C: raw OCO PendingCancel / Held parent waits cleanly when held and cancels when closeDue', async () => {
    const fx = await jevFixture(100, 60)
    const at = fx.baseAt
    const qty = shares(60)
    const oco = fx.makeOcoIntent(qty, IntentState.Acknowledged, 'nflx-raw-oco-state', '3'.repeat(64))
    const open = ocoOrders(oco, 'raw-oco', at, { status: OrderStatus.Pending })
    for (const [status, state] of [
      [BrokerOrderStatus.New, 'Working'],
      [BrokerOrderStatus.PendingCancel, 'PendingCancel'],
      [BrokerOrderStatus.Held, 'Held'],
    ] as const) {
      expect(classifyOcoRawLegState({ open, rawParent: rawOco(open, status) })).toBe(state)
    }
    const positions = [fx.makePosition(at, qty)]
    const entry = fx.makeEntryOrder(at, OrderStatus.Canceled, qty)
    const cancels: string[] = []
    const check = (status: BrokerOrderStatus, closeDue: boolean) =>
      run(fx, {
        at,
        reconciliation: fx.makeRecon(at, positions, [entry, ...open], rawGroup(oco, rawOco(open, status))),
        protective: [fx.terminalEntry, storedOco(fx, oco)],
        closeDue,
        cancels,
        portfolio: () => fx.makePortfolio(fx.makeRecon(at, positions, [entry]), qty),
      })
    expect(await check(BrokerOrderStatus.PendingCancel, false)).toEqual(wait(at, 'PROTECTION_CANCEL_PENDING'))
    expect(await check(BrokerOrderStatus.Held, false)).toEqual(wait(at, 'PROTECTION_AWAITING_RECONCILIATION'))
    expect(cancels).toEqual([])
    expectCancellation(await check(BrokerOrderStatus.PendingCancel, true), cancels, open[0], at)
  })

  test.each([
    { label: 'NFLX long', short: false, chained: false },
    { label: 'INTC short', short: true, chained: false },
    { label: 'NFLX long chained', short: false, chained: true },
    { label: 'INTC short chained', short: true, chained: true },
  ])(
    'OCO partial-fill lifecycle: rearm -> hold -> closeDue cancel (long/short/chained/stop) -> Ready ($label)',
    async ({ short, chained }) => {
      const fx = await jevFixture(100, 100, short)
      const entryQty = shares(100)
      const qty = shares(chained ? 40 : 60)
      const at = after(fx.baseAt, 10_000)
      const settledAt = after(at, 10_000)
      const history: StoredIntent[] = [fx.terminalEntry]
      const disposed: Order[] = []
      // A 40-share fill leaves 60, followed by another 20-share fill in the chained case.
      const partial = (id: string, quantity: number, filled: number, createdAt: string) => {
        const intent = fx.makeOcoIntent(
          shares(quantity),
          IntentState.Terminal,
          `closed-${id}`,
          id.repeat(64),
          createdAt,
        )
        history.push(storedOco(fx, intent, createdAt))
        disposed.push(
          ...ocoOrders(intent, `closed-${id}`, at, { filled: shares(filled), status: OrderStatus.Canceled }),
        )
      }
      partial('1', 100, 40, fx.baseAt)
      if (chained) partial('2', 60, 20, after(fx.baseAt, 5000))
      const current = fx.makeOcoIntent(qty, IntentState.Acknowledged, 'active-oco', '3'.repeat(64), at)
      const record = storedOco(fx, current, chained ? at : settledAt)
      const open = ocoOrders(current, 'active', at)
      const position = [fx.makePosition(at, qty)]
      const prior = [fx.makeEntryOrder(at, OrderStatus.Filled, entryQty), ...disposed]
      const reconciliation = fx.makeRecon(
        at,
        position,
        [...prior, ...open],
        chained ? undefined : rawGroup(current, rawOco(open, BrokerOrderStatus.New)),
      )
      const cancels: string[] = []
      const options = {
        at,
        reconciliation,
        protective: [...history, record],
        cancels,
        portfolio: () => fx.makePortfolio(fx.makeRecon(at, position, prior), entryQty, entryQty - qty),
      }
      expect(await run(fx, options)).toMatchObject(wait(at, 'JEV_POSITION_HELD'))
      expect(cancels).toEqual([])
      expectCancellation(await run(fx, { ...options, closeDue: true }), cancels, open[0], at)
      const terminal: StoredIntent = {
        ...record,
        intent: { ...current, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Canceled },
        stateVersion: 4,
        updatedAt: settledAt,
      }
      const settled = fx.makeRecon(
        settledAt,
        [fx.makePosition(settledAt, qty)],
        [
          ...prior.map((order) => ({ ...order, observedAt: settledAt })),
          ...open.map((order) => ({ ...order, status: OrderStatus.Canceled, observedAt: settledAt })),
        ],
      )
      expect(
        await run(fx, {
          at: settledAt,
          reconciliation: settled,
          protective: [...history, terminal],
          closeDue: true,
          portfolio: () => fx.makePortfolio(settled, entryQty, entryQty - qty),
        }),
      ).toEqual({ _tag: 'Ready' })
    },
  )

  test('OCO partial-fill lifecycle: standalone StopLimit replacement cancels on closeDue', async () => {
    const fx = await jevFixture(100, 100)
    const at = after(fx.baseAt, 5000)
    const original = fx.makeOcoIntent(shares(100), IntentState.Terminal, 'nflx-oco-to-stop-1', '7'.repeat(64))
    const [profit, stop] = ocoOrders(original, 'sts-oco1', at, { filled: shares(40), status: OrderStatus.Canceled })
    const { stopPriceMicros, stopLimitPriceMicros } = fx.plan.levels
    const replacement: Intent = {
      ...original,
      intentId: '8'.repeat(64),
      clientOrderId: 'nflx-standalone-stop-2',
      orderType: OrderType.StopLimit,
      quantityAtoms: shares(60).toString(),
      limitPriceMicros: stopLimitPriceMicros,
      notionalLimitMicros: (60n * BigInt(stopLimitPriceMicros)).toString(),
      state: IntentState.Acknowledged,
      createdAt: at,
      protection: { _tag: 'StopLimit', stopPriceMicros, entryDecisionHash: fx.document.contentHash },
    }
    const { parentBrokerOrderId: _parent, ...standalone } = stop
    const order: Order = {
      ...standalone,
      brokerOrderId: 'sts-stop2',
      clientOrderId: replacement.clientOrderId,
      intentId: replacement.intentId,
      quantityAtoms: replacement.quantityAtoms,
      status: OrderStatus.New,
    }
    const cancels: string[] = []
    const result = await run(fx, {
      at,
      closeDue: true,
      cancels,
      reconciliation: fx.makeRecon(
        at,
        [fx.makePosition(at, shares(60))],
        [fx.makeEntryOrder(at, OrderStatus.Filled, shares(100)), profit, stop, order],
      ),
      protective: [fx.terminalEntry, storedOco(fx, original, fx.baseAt), storedOco(fx, replacement, at)],
    })
    expectCancellation(result, cancels, order, at)
  })

  test('OCO replacement protection bypasses unrelated committedClosure on closeDue and cancels newer OCO', async () => {
    const fx = await alphaResidual('prot-rec-oco-closure-acct', 120_000)
    const { t1, residualA, protA } = fx
    const at = after(t1, 10_000)
    const first = { ...fx.ocoIntent, createdAt: t1 }
    const { terminalOutcome: _outcome, ...parent } = first
    const replacement: Intent = {
      ...parent,
      intentId: 'b'.repeat(64),
      clientOrderId: 'oco2-with-closure',
      quantityAtoms: residualA.toString(),
      notionalLimitMicros: ((residualA * BigInt(protA.profitLimitPriceMicros)) / quantityScale).toString(),
      state: IntentState.Acknowledged,
      createdAt: at,
    }
    const old = ocoOrders(first, 'cls-oco1', at, { filled: quantityScale, status: OrderStatus.Canceled })
    const open = ocoOrders(replacement, 'cls-oco2', at)
    const cancels: string[] = []
    const result = await run(fx.context, {
      at,
      reconciliation: fx.reconciliation(at, residualA, [...old, ...open]),
      closeDue: true,
      cancels,
      protective: [
        fx.filledA,
        { ...fx.ocoRecord, intent: first },
        { intent: replacement, stateVersion: 2, updatedAt: at },
      ],
      committedClosure: fx.closure(),
    })
    expectCancellation(result, cancels, open[0], at)
  })

  test('resumeResidualClose propagates IntentStore errors instead of swallowing them as awaiting reconciliation', async () => {
    const fx = await alphaResidual('prot-rec-store-err-acct')
    const { t1, partialOcoParent, canceledOcoStop } = fx
    const storeFailure = new IntentStoreError({
      failure: 'query',
      operation: 'read',
      message: 'simulated db timeout',
    })
    const res = await Effect.runPromise(
      Effect.result(
        observe(fx.context, {
          at: t1,
          reconciliation: fx.reconciliation(t1, fx.residualA, [partialOcoParent, canceledOcoStop], {}),
          protective: [fx.filledA, fx.ocoRecord],
          closeDue: true,
          committedClosure: fx.closure(),
          read: (id) =>
            id === fx.ocoIntent.intentId ? Effect.fail(storeFailure) : Effect.succeed(Option.some(fx.filledA)),
        }),
      ),
    )
    expect(Result.isFailure(res)).toBe(true)
    if (Result.isFailure(res)) {
      expect(res.failure).toBeInstanceOf(CycleRunnerError)
      expect(res.failure.failure).toBe('operational')
      expect(res.failure.cause).toBeInstanceOf(IntentStoreError)
      expect(res.failure.cause).toBe(storeFailure)
    }
  })

  test('lag and contradictory evidence remain blocked even when replacement OCO is open', async () => {
    const fx = await jevFixture(100, 100)
    const at = after(fx.baseAt, 10_000)
    const staleAt = after(at, -fx.policy.maxBrokerStateAgeMs - 1000)
    const entry = fx.makeEntryOrder(at, OrderStatus.Filled, shares(100))
    const first = fx.makeOcoIntent(shares(100), IntentState.Terminal, 'nflx-ctr-oco-1', '1'.repeat(64))
    const second = fx.makeOcoIntent(shares(60), IntentState.Acknowledged, 'nflx-ctr-oco-2', '2'.repeat(64), at)
    const third = fx.makeOcoIntent(shares(60), IntentState.Acknowledged, 'nflx-ctr-oco-3', '3'.repeat(64), at)
    const old = storedOco(fx, first, fx.baseAt)
    const active = storedOco(fx, second, at)
    const records = [fx.terminalEntry, old, active]
    const [partial, sibling] = ocoOrders(first, 'ctr-oco1', at, { filled: shares(40), status: OrderStatus.Canceled })
    const [profit, stop] = ocoOrders(second, 'ctr-oco2', at)
    const prior = [entry, partial, sibling]
    const orders = [...prior, profit, stop]
    const position = fx.makePosition(at, shares(60))
    const base = fx.makeRecon(at, [position], orders)
    const withOrders = (...current: Order[]) => fx.makeRecon(at, [position], [...prior, ...current])
    const inventory = (n: number) => fx.makeRecon(at, [fx.makePosition(at, shares(n))], orders)
    const replacement = (n: number) => {
      const intent = { ...second, quantityAtoms: shares(n).toString() }
      return {
        reconciliation: withOrders(...ocoOrders(intent, 'ctr-oco2', at)),
        protective: [fx.terminalEntry, old, { ...active, intent }],
      }
    }
    const { intentId: _owner, ...unowned } = profit
    const cases: readonly {
      label: string
      reconciliation?: ReconciliationPassResult
      protective?: readonly StoredIntent[]
    }[] = [
      { label: 'position lag 100 > 60', reconciliation: inventory(100) },
      { label: 'position lag 80 > 60', reconciliation: inventory(80) },
      { label: 'replacement qty 100 > 60', ...replacement(100) },
      { label: 'replacement qty 40 < inventory 60', ...replacement(40) },
      {
        label: 'unowned active exit alongside oco1 and oco2',
        reconciliation: withOrders(profit, stop, {
          ...unowned,
          brokerOrderId: 'ctr-unowned-exit',
          clientOrderId: 'ctr-unowned-exit',
        }),
      },
      {
        label: 'overlapping open protection intents oco2 and oco3',
        reconciliation: withOrders(profit, stop, ocoOrders(third, 'ctr-oco3', at)[0]),
        protective: [...records, storedOco(fx, third, at)],
      },
      {
        label: 'stale observedAt on oco2 orders',
        reconciliation: withOrders(...ocoOrders(second, 'ctr-oco2', staleAt)),
      },
      {
        label: 'oco2 Terminal in IntentStore while open on broker',
        protective: [
          fx.terminalEntry,
          old,
          { ...active, intent: { ...second, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Canceled } },
        ],
      },
      {
        label: 'oco1 Acknowledged (not Terminal) while oco2 is open',
        protective: [fx.terminalEntry, { ...old, intent: { ...first, state: IntentState.Acknowledged } }, active],
      },
      {
        label: 'oco2 createdAt earlier than oco1 createdAt',
        protective: [fx.terminalEntry, old, { ...active, intent: { ...second, createdAt: after(fx.baseAt, -1000) } }],
      },
      {
        label: 'mismatched oco2Stop parentBrokerOrderId',
        reconciliation: withOrders(profit, { ...stop, parentBrokerOrderId: 'wrong-parent-id' }),
      },
      { label: 'reversed position inventory < 0 while oco2 open', reconciliation: inventory(-10) },
      {
        label: 'inexact accounting on closeDue while oco2 open',
        reconciliation: {
          ...base,
          report: { ...base.report, metrics: { ...base.report.metrics, accountingExact: false } },
        },
      },
      {
        label: 'reconciliation Discrepancy on closeDue while oco2 open',
        reconciliation: {
          ...base,
          brokerState: {
            ...base.brokerState,
            reconciliation: { ...base.brokerState.reconciliation, status: ReconciliationStatus.Discrepancy },
          },
        },
      },
      {
        label: 'unknownOrderCount > 0 on closeDue while oco2 open',
        reconciliation: { ...base, brokerState: { ...base.brokerState, unknownOrderCount: 1 } },
      },
      {
        label: 'missing historical oco1Stop sibling while oco2 open',
        reconciliation: fx.makeRecon(at, [position], [entry, partial, profit, stop]),
      },
    ]
    // Prove the shared input would cancel in the absence of contradictory evidence.
    const recorded: string[] = []
    expectCancellation(
      await run(fx, { at, reconciliation: base, protective: records, cancels: recorded, closeDue: true }),
      recorded,
      profit,
      at,
    )
    for (const scenario of cases) {
      const commits: Intent[] = []
      const cancels: string[] = []
      const reconciliation = scenario.reconciliation ?? base
      const result = await run(fx, {
        at,
        reconciliation,
        protective: scenario.protective ?? records,
        closeDue: true,
        commits,
        cancels,
        portfolio: () => fx.makePortfolio(reconciliation, shares(100), shares(40)),
      })
      expect(commits, scenario.label).toEqual([])
      expect(cancels, scenario.label).toEqual([])
      expect(result, scenario.label).toEqual(wait(at, 'PROTECTION_AWAITING_RECONCILIATION'))
    }
  })

  const brokerMatrix = async (short: boolean, t: string) => {
    const fx = await jevFixture(100, 100, short)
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
      childQty = 100,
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
      return { orders: [contract(profit, false), contract(stop, true)] as const, group: rawGroup(a.intent, parent)[0]! }
    }
    return { fx, entry, old, next, rec, pair }
  }

  test('lag matrix: approved protection resumption blocks stale lag across canceled/rejected/expired siblings and mixed fills', async () => {
    for (const short of [false, true]) {
      const t = '2026-09-04T14:30:44.000Z'
      const { fx, entry, old, rec, pair } = await brokerMatrix(short, t)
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
          records.push({ ...rec({ ...replacement, riskDecisionId: decision.decisionId }), decision: decision })
        }
        const orders = [fx.makeEntryOrder(t, OrderStatus.Filled, 100n * quantityScale), ...prior.orders]
        const recon = fx.makeRecon(t, [fx.makePosition(t, BigInt(params.visible) * quantityScale)], orders, [
          prior.group,
        ])
        const commits: Intent[] = []
        const result = await run(fx, {
          at: t,
          reconciliation: recon,
          protective: records,
          commits,
          submissions: [submitAcceptedEvent(old.intent, 'p-first', fx.baseAt)],
          portfolio: () => fx.makePortfolio(recon, shares(100), shares(100 - params.visible)),
        })
        if (params.visible > 60) {
          expect(commits, params.label).toEqual([])
          expect(result, params.label).toEqual(wait(t, 'PROTECTION_AWAITING_RECONCILIATION'))
          return
        }
        const resume = params.approved === 60
        expect(
          commits.map((intent) => intent.quantityAtoms),
          params.label,
        ).toEqual(resume ? [] : [shares(60).toString()])
        const chosen = resume ? records[2]!.intent : commits[0]!
        expect(chosen.quantityAtoms, params.label).toBe(shares(60).toString())
        expect(result, params.label).toEqual(submitted(fx, chosen, t))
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

  test.each([false, true])(
    'at close only a linked stop can outlive a canceled replacement parent (short=%s)',
    async (short) => {
      const at = '2026-09-04T19:56:00.000Z'
      const { fx, entry, old, next, rec, pair } = await brokerMatrix(short, at)
      const canceled = rec({ ...next.intent, state: IntentState.Terminal }, TerminalOutcome.Canceled)
      const prior = pair(old, 'first', BrokerOrderStatus.Canceled, BrokerOrderStatus.Canceled, 40, 0)
      const current = pair(canceled, 'rest', BrokerOrderStatus.Canceled, BrokerOrderStatus.New, 10, 0, 50)
      const [parent, stop] = current.orders
      for (const scenario of ['close', 'hold', 'unlinked', 'stale', 'lag', 'lookup-only']) {
        const cancels: string[] = []
        const observed = scenario === 'stale' ? { ...parent, observedAt: fx.baseAt } : parent
        const child = scenario === 'unlinked' ? { ...stop, parentBrokerOrderId: 'other' } : stop
        const orders = [fx.makeEntryOrder(at, OrderStatus.Filled, shares(100)), ...prior.orders, observed, child]
        const positions = [fx.makePosition(at, shares(scenario === 'lag' ? 60 : 50))]
        const result = await run(fx, {
          at,
          reconciliation: fx.makeRecon(at, positions, orders, [prior.group, current.group]),
          closeDue: scenario !== 'hold',
          recoveryOnly: scenario === 'lookup-only',
          protective: [entry, old, canceled],
          cancels,
        })
        if (scenario === 'close') expectCancellation(result, cancels, stop, at)
        else {
          expect(cancels, scenario).toEqual([])
          expect(result, scenario).toEqual(
            wait(at, scenario === 'lookup-only' ? 'PROTECTION_CANCEL_PENDING' : 'PROTECTION_AWAITING_RECONCILIATION'),
          )
        }
      }
      // If the broker has not resized the 60-share stop, target and stop fills can settle
      // the position while the stop is still working. Only a fully explained flat position qualifies.
      const S = BrokerOrderStatus
      for (const [filled, inventory] of [
        [50, 0],
        [49, 0],
        [50, -1],
      ] as const) {
        const unresized = pair(canceled, 'rest', S.Canceled, S.PartiallyFilled, 10, filled, 60)
        const orders = [fx.makeEntryOrder(at, OrderStatus.Filled, shares(100)), ...prior.orders, ...unresized.orders]
        const positions = inventory === 0 ? [] : [fx.makePosition(at, shares(inventory))]
        const cancels: string[] = []
        const result = await run(fx, {
          at,
          reconciliation: fx.makeRecon(at, positions, orders, [prior.group, unresized.group]),
          closeDue: true,
          protective: [entry, old, canceled],
          cancels,
        })
        if (filled === 50 && inventory === 0) expectCancellation(result, cancels, unresized.orders[1], at)
        else {
          expect(cancels).toEqual([])
          expect(result).toEqual(wait(at, 'PROTECTION_AWAITING_RECONCILIATION'))
        }
      }
    },
  )

  test('90-case protected-state close cancellation matrix passes across long and short', async () => {
    for (const short of [false, true]) {
      const t = '2026-09-04T19:56:00.000Z'
      const { fx, entry, old, next, rec, pair } = await brokerMatrix(short, t)
      const { marketData: _unused, ...closing } = fx
      const S = BrokerOrderStatus
      const histories = {
        none: null,
        oldTP: pair(old, 'first', S.Canceled, S.Canceled, 40, 0),
        oldStop: pair(old, 'first', S.Canceled, S.Canceled, 0, 40),
        oldMixed: pair(old, 'first', S.Canceled, S.Canceled, 30, 10),
        oldTPRejected: pair(old, 'first', S.Canceled, S.Rejected, 40, 0),
      }
      const variants = [
        ['regular', S.New, S.Held, 0],
        ['pendingCancel', S.PendingCancel, S.Held, 0],
        ['pendingReplace', S.PendingReplace, S.Held, 0],
        ['held', S.Held, S.Held, 0],
        ['partFill', S.PartiallyFilled, S.Held, 10],
        ['tooLate', S.New, S.Held, 0],
        ['canceled', S.Canceled, S.Canceled, 0],
        ['stale', S.New, S.Held, 0],
        ['recoveryOnly', S.New, S.Held, 0],
      ] as const
      for (const [history, prior] of Object.entries(histories)) {
        for (const [type, parentStatus, stopStatus, filled] of variants) {
          const label = `${short ? 'short' : 'long'} ${history} ${type}`
          const current = pair(next, 'rest', parentStatus, stopStatus, filled, 0, 60 - filled)
          const [profit] = current.orders
          const protective = [
            entry,
            ...(prior ? [old] : []),
            type === 'canceled' ? rec({ ...next.intent, state: IntentState.Terminal }, TerminalOutcome.Canceled) : next,
          ]
          const orders = [
            fx.makeEntryOrder(t, OrderStatus.Filled, shares(prior ? 100 : 60)),
            ...(prior?.orders ?? []),
            ...current.orders,
          ]
          const reconciliation = fx.makeRecon(t, [fx.makePosition(t, shares(60 - filled))], orders, [
            ...(prior ? [prior.group] : []),
            current.group,
          ])
          const cancels: string[] = []
          const at = after(t, type === 'tooLate' ? 241_000 : type === 'stale' ? fx.policy.maxBrokerStateAgeMs + 1 : 0)
          const result = await run(closing, {
            at,
            reconciliation,
            protective,
            cancels,
            closeDue: true,
            recoveryOnly: type === 'recoveryOnly',
            submissions: [
              submitAcceptedEvent(next.intent, profit.brokerOrderId, fx.baseAt),
              submitAcceptedEvent(old.intent, 'p-first', fx.baseAt),
            ],
          })
          if (type === 'canceled') {
            expect(cancels, label).toEqual([])
            expect(result, label).toEqual({ _tag: 'Ready' })
          } else if (type === 'recoveryOnly') {
            expect(cancels, label).toEqual([])
            expect(result, label).toEqual(wait(at, 'PROTECTION_CANCEL_PENDING'))
          } else if (type === 'stale' && prior) {
            expect(cancels, label).toEqual([])
            expect(result, label).toEqual(wait(at, 'PROTECTION_AWAITING_RECONCILIATION'))
          } else {
            // With no historical disposal the ordinary close path still cancels its own protection.
            expect(cancels, label).toEqual([`${next.intent.intentId}:p-rest`])
            expect(result, label).toMatchObject({
              _tag: 'PostMutationReconciliation',
              observedAt: at,
              logContext: { intentId: next.intent.intentId, mutationAction: 'CANCEL', mutationPhase: 'CLOSE' },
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
      dayStartEquityMicros: '500000000000',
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

      const request = makeOco(60n)
      // Either executable price must fit the immutable per-order cap.
      const worstLegMicros = 60n * (short ? 102_100_000n : profitLimitMicros)
      const submitAtCap = (cap: bigint) =>
        validateExecutionBrokerSubmitSnapshot(auth, limits, request, snapshot, observedAt, {
          ...context,
          hardCloseLimits: { maxDailyLossMicros: limits.maxDailyLossMicros, maxOrderNotionalMicros: cap.toString() },
        })
      expect(submitAtCap(worstLegMicros)).toMatchObject({ _tag: 'Success' })
      expect(submitAtCap(worstLegMicros - 1n)).toMatchObject({
        _tag: 'Failure',
        failure: { _tag: 'OrderNotionalLimitExceeded', proposedMicros: worstLegMicros.toString() },
      })
      if (short) {
        const opening: Intent = {
          ...request,
          protection: {
            _tag: 'Bracket',
            stopPriceMicros: '94000000',
            stopLimitPriceMicros: '93000000',
            profitLimitPriceMicros: '100000000',
          },
        }
        expect(
          validateExecutionBrokerSubmitSnapshot(auth, limits, opening, snapshot, observedAt, context),
        ).toMatchObject({
          _tag: 'Failure',
          failure: { _tag: 'CloseOnlyOrderNotReducing' },
        })
      } else {
        const rearm: Intent = {
          ...request,
          protection: {
            _tag: 'Oco',
            stopPriceMicros: '38000000',
            stopLimitPriceMicros: '37900000',
            profitLimitPriceMicros: profitLimitMicros.toString(),
            entryDecisionHash,
          },
        }
        const marked = {
          ...brokerPosition,
          marketPriceMicros: '40000000',
          marketValueMicros: '2400000000',
          unrealizedPnlMicros: '-3600000000',
        }
        expect(
          validateExecutionBrokerSubmitSnapshot(
            auth,
            limits,
            rearm,
            { ...snapshot, positions: [marked] },
            observedAt,
            context,
          ),
        ).toMatchObject({ _tag: 'Success' })
      }
    }
  })

  test.each([
    { label: 'LONG BRACKET', short: false, kind: 'BRACKET' as const },
    { label: 'SHORT BRACKET', short: true, kind: 'BRACKET' as const },
    { label: 'LONG OCO', short: false, kind: 'OCO' as const },
    { label: 'SHORT OCO', short: true, kind: 'OCO' as const },
  ])(
    'stalled partial StopLimit with open sibling Limit cancels stop first and never deadlocks or reports protected ($label)',
    async ({ short, kind }) => {
      const fx = await jevFixture(100, 100, short)
      const at = fx.baseAt
      const entryQty = shares(100)
      const stopFilled = shares(40)
      const residual = shares(60)
      const entry = fx.makeEntryOrder(at, OrderStatus.Filled, entryQty)
      const ocoIntent =
        kind === 'OCO'
          ? fx.makeOcoIntent(entryQty, IntentState.Acknowledged, `stall-${short ? 's' : 'l'}`, '9'.repeat(64))
          : undefined
      const ownerIntent = ocoIntent ?? fx.entryIntent
      const baseOrders = ocoOrders(
        ocoIntent ?? fx.makeOcoIntent(entryQty, IntentState.Acknowledged, 'bracket-proxy', fx.entryIntent.intentId),
        `stall-${kind}`,
        at,
        { status: OrderStatus.New, stopStatus: OrderStatus.PartiallyFilled },
      )
      const profit: Order = {
        ...baseOrders[0],
        intentId: ownerIntent.intentId,
        ...(kind === 'BRACKET' ? { parentBrokerOrderId: entry.brokerOrderId } : {}),
        status: OrderStatus.New,
        filledQuantityAtoms: '0',
      }
      const stop: Order = {
        ...baseOrders[1],
        intentId: ownerIntent.intentId,
        parentBrokerOrderId: kind === 'BRACKET' ? entry.brokerOrderId : profit.brokerOrderId,
        status: OrderStatus.PartiallyFilled,
        filledQuantityAtoms: stopFilled.toString(),
      }
      const protective = ocoIntent === undefined ? [fx.terminalEntry] : [fx.terminalEntry, storedOco(fx, ocoIntent, at)]
      const makeMarkedPortfolio = (
        recon: ReconciliationPassResult,
        exitRequestedAt: string | null,
        disposed = stopFilled,
      ) =>
        Result.getOrThrow(
          decodeJevPortfolio({
            ...fx.makePortfolio(
              fx.makeRecon(recon.brokerState.positionsObservedAt, recon.brokerState.positions, [entry]),
              entryQty,
              disposed,
            ),
            brokerState: recon.brokerState,
            protectionIntentIds: [ownerIntent.intentId],
            exitRequestedAt,
          }),
        ) as ReturnType<JevFixture['makePortfolio']>

      // Both closeDue=false and closeDue=true, and both exitRequestedAt=null and latched.
      for (const closeDue of [false, true]) {
        for (const exitRequestedAt of [null, at] as const) {
          const recon = fx.makeRecon(at, [fx.makePosition(at, residual)], [entry, profit, stop])
          const cancels: string[] = []
          const commits: Intent[] = []
          const res = await run(fx, {
            at,
            reconciliation: recon,
            protective,
            closeDue,
            cancels,
            commits,
            portfolio: () => makeMarkedPortfolio(recon, exitRequestedAt),
          })
          expect(commits, `closeDue=${closeDue} exitRequestedAt=${exitRequestedAt}`).toEqual([])
          expectCancellation(res, cancels, stop, at)
        }
      }

      // Raw sibling PendingCancel must NOT defer cancellation behind a stalled partial stop.
      if (kind === 'OCO' && ocoIntent !== undefined) {
        const pendingRecon = fx.makeRecon(
          at,
          [fx.makePosition(at, residual)],
          [entry, { ...profit, status: OrderStatus.Pending }, stop],
          rawGroup(
            ocoIntent,
            rawOco([{ ...profit, status: OrderStatus.Pending }, stop], BrokerOrderStatus.PendingCancel),
          ),
        )
        const cancels: string[] = []
        const res = await run(fx, {
          at,
          reconciliation: pendingRecon,
          protective,
          closeDue: false,
          cancels,
          portfolio: () => makeMarkedPortfolio(pendingRecon, null),
        })
        expectCancellation(res, cancels, stop, at)
      }

      // Negative control 1: position lagging behind 40-share fill (still showing 100).
      const laggingRecon = fx.makeRecon(at, [fx.makePosition(at, entryQty)], [entry, profit, stop])
      const lagCancels: string[] = []
      expect(
        await run(fx, {
          at,
          reconciliation: laggingRecon,
          protective,
          cancels: lagCancels,
          portfolio: () => makeMarkedPortfolio(laggingRecon, null, 0n),
        }),
      ).toEqual(wait(at, 'PROTECTION_AWAITING_RECONCILIATION'))
      expect(lagCancels).toEqual([])

      // Negative control 2: stale observedAt on open sibling Limit.
      const staleAt = after(at, -fx.policy.maxBrokerStateAgeMs - 1_000)
      const staleRecon = fx.makeRecon(
        at,
        [fx.makePosition(at, residual)],
        [entry, { ...profit, observedAt: staleAt }, stop],
      )
      const staleCancels: string[] = []
      expect(
        await run(fx, {
          at,
          reconciliation: staleRecon,
          protective,
          cancels: staleCancels,
          portfolio: () => makeMarkedPortfolio(staleRecon, null),
        }),
      ).toEqual(wait(at, 'PROTECTION_AWAITING_RECONCILIATION'))
      expect(staleCancels).toEqual([])

      // Negative control 3: unrelated/unowned active exit order alongside group.
      const unownedExit: Order = {
        ...profit,
        brokerOrderId: 'unowned-extra-exit',
        clientOrderId: 'unowned-extra-exit',
        intentId: 'd'.repeat(64),
      }
      const extraRecon = fx.makeRecon(at, [fx.makePosition(at, residual)], [entry, profit, stop, unownedExit])
      const extraCancels: string[] = []
      expect(
        await run(fx, {
          at,
          reconciliation: extraRecon,
          protective,
          cancels: extraCancels,
          portfolio: () => makeMarkedPortfolio(extraRecon, null),
        }),
      ).toEqual(wait(at, 'PROTECTION_AWAITING_RECONCILIATION'))
      expect(extraCancels).toEqual([])
    },
  )

  test.each([false, true])(
    'terminal partial StopLimit with surviving sibling Limit cancels sibling then releases exact residual (short=%s)',
    async (short) => {
      const fx = await jevFixture(100, 100, short)
      const at = fx.baseAt
      const settledAt = after(at, 5_000)
      const entryQty = shares(100)
      const stopFilled = shares(40)
      const residual = shares(60)
      const entry = fx.makeEntryOrder(at, OrderStatus.Filled, entryQty)
      const baseOrders = ocoOrders(
        fx.makeOcoIntent(entryQty, IntentState.Acknowledged, 'bracket-surviving', fx.entryIntent.intentId),
        'surviving',
        at,
        { status: OrderStatus.New, stopStatus: OrderStatus.Canceled },
      )
      const profit: Order = { ...baseOrders[0], parentBrokerOrderId: entry.brokerOrderId, filledQuantityAtoms: '0' }
      const canceledStop: Order = {
        ...baseOrders[1],
        parentBrokerOrderId: entry.brokerOrderId,
        status: OrderStatus.Canceled,
        filledQuantityAtoms: stopFilled.toString(),
      }
      const recon = fx.makeRecon(at, [fx.makePosition(at, residual)], [entry, profit, canceledStop])
      const cancels: string[] = []
      const commits: Intent[] = []
      const portfolio = (r: ReconciliationPassResult) =>
        Result.getOrThrow(
          decodeJevPortfolio({
            ...fx.makePortfolio(
              fx.makeRecon(r.brokerState.positionsObservedAt, r.brokerState.positions, [entry]),
              entryQty,
              stopFilled,
            ),
            brokerState: r.brokerState,
            protectionIntentIds: [fx.entryIntent.intentId],
            exitRequestedAt: at,
          }),
        ) as ReturnType<JevFixture['makePortfolio']>

      // Step 1: surviving profit Limit must be canceled (not deadlocked in PROTECTION_AWAITING_RECONCILIATION).
      const cancelResult = await run(fx, {
        at,
        reconciliation: recon,
        protective: [fx.terminalEntry],
        cancels,
        commits,
        portfolio: () => portfolio(recon),
      })
      expect(commits).toEqual([])
      expectCancellation(cancelResult, cancels, profit, at)

      // Step 2: once surviving profit is terminal and reconciled, release exact 60-share residual without duplicate stop.
      const settledRecon = fx.makeRecon(
        settledAt,
        [fx.makePosition(settledAt, residual)],
        [
          { ...entry, observedAt: settledAt },
          { ...profit, status: OrderStatus.Canceled, observedAt: settledAt },
          { ...canceledStop, observedAt: settledAt },
        ],
      )
      const ready = await run(fx, {
        at: settledAt,
        reconciliation: settledRecon,
        protective: [fx.terminalEntry],
        commits,
        portfolio: () => portfolio(settledRecon),
      })
      expect(commits).toEqual([])
      expect(ready).toMatchObject({
        _tag: 'Ready',
        exitTarget: {
          reason: JevExitReason.ProtectionReleased,
          symbols: [entry.symbol],
          targetWeights: { [entry.symbol]: 0 },
        },
      })
    },
  )

  test.each([
    { short: false, profitQty: 100, stopQty: 100 },
    { short: true, profitQty: 100, stopQty: 100 },
    { short: false, profitQty: 60, stopQty: 90 },
    { short: true, profitQty: 60, stopQty: 90 },
  ])(
    'dual-leg partial fill race cancels stop first, then profit, then releases exact residual (short=$short, profit=$profitQty, stop=$stopQty)',
    async ({ short, profitQty, stopQty }) => {
      const fx = await jevFixture(100, 100, short)
      const at = fx.baseAt
      const step2At = after(at, 5_000)
      const step3At = after(at, 10_000)
      const entryQty = shares(100)
      const profitFilled = shares(10)
      const stopFilled = shares(40)
      const residual = shares(50)
      const entry = fx.makeEntryOrder(at, OrderStatus.Filled, entryQty)
      const baseOrders = ocoOrders(
        fx.makeOcoIntent(entryQty, IntentState.Acknowledged, 'dual-partial', fx.entryIntent.intentId),
        'dual',
        at,
        { status: OrderStatus.PartiallyFilled, stopStatus: OrderStatus.PartiallyFilled },
      )
      const profit: Order = {
        ...baseOrders[0],
        parentBrokerOrderId: entry.brokerOrderId,
        quantityAtoms: shares(profitQty).toString(),
        filledQuantityAtoms: profitFilled.toString(),
      }
      const stop: Order = {
        ...baseOrders[1],
        parentBrokerOrderId: entry.brokerOrderId,
        quantityAtoms: shares(stopQty).toString(),
        filledQuantityAtoms: stopFilled.toString(),
      }
      const makePort = (r: ReconciliationPassResult, exitRequestedAt: string | null) =>
        Result.getOrThrow(
          decodeJevPortfolio({
            ...fx.makePortfolio(
              fx.makeRecon(r.brokerState.positionsObservedAt, r.brokerState.positions, [entry]),
              entryQty,
              profitFilled + stopFilled,
            ),
            brokerState: r.brokerState,
            protectionIntentIds: [fx.entryIntent.intentId],
            exitRequestedAt,
          }),
        ) as ReturnType<JevFixture['makePortfolio']>

      for (const visible of [entryQty - profitFilled, entryQty - stopFilled, residual - stopFilled]) {
        const mismatched = fx.makeRecon(at, [fx.makePosition(at, visible)], [entry, profit, stop])
        expect(
          await run(fx, {
            at,
            reconciliation: mismatched,
            protective: [fx.terminalEntry],
            portfolio: () => makePort(mismatched, null),
          }),
        ).toEqual(wait(at, 'PROTECTION_AWAITING_RECONCILIATION'))
      }

      // Step 1: cancel StopLimit first.
      const r1 = fx.makeRecon(at, [fx.makePosition(at, residual)], [entry, profit, stop])
      const c1: string[] = []
      const res1 = await run(fx, {
        at,
        reconciliation: r1,
        protective: [fx.terminalEntry],
        cancels: c1,
        portfolio: () => makePort(r1, null),
      })
      expectCancellation(res1, c1, stop, at)

      // Step 2: stop is terminal Canceled, profit is still PartiallyFilled -> cancel surviving profit.
      const r2 = fx.makeRecon(
        step2At,
        [fx.makePosition(step2At, residual)],
        [
          { ...entry, observedAt: step2At },
          { ...profit, observedAt: step2At },
          { ...stop, status: OrderStatus.Canceled, observedAt: step2At },
        ],
      )
      const c2: string[] = []
      const res2 = await run(fx, {
        at: step2At,
        reconciliation: r2,
        protective: [fx.terminalEntry],
        cancels: c2,
        portfolio: () => makePort(r2, at),
      })
      expectCancellation(res2, c2, profit, step2At)

      // Step 3: both legs terminal -> Ready with exact 50-share residual.
      const r3 = fx.makeRecon(
        step3At,
        [fx.makePosition(step3At, residual)],
        [
          { ...entry, observedAt: step3At },
          { ...profit, status: OrderStatus.Canceled, observedAt: step3At },
          { ...stop, status: OrderStatus.Canceled, observedAt: step3At },
        ],
      )
      const commits: Intent[] = []
      const res3 = await run(fx, {
        at: step3At,
        reconciliation: r3,
        protective: [fx.terminalEntry],
        commits,
        portfolio: () => makePort(r3, at),
      })
      expect(commits).toEqual([])
      expect(res3).toMatchObject({
        _tag: 'Ready',
        exitTarget: { reason: JevExitReason.ProtectionReleased, symbols: [entry.symbol] },
      })
    },
  )

  test.each([false, true])(
    'cancel reject and race recovery never double-sell or duplicate stops (short=%s)',
    async (short) => {
      const fx = await jevFixture(100, 100, short)
      const at = fx.baseAt
      const settledAt = after(at, 5_000)
      const entryQty = shares(100)
      const entry = fx.makeEntryOrder(at, OrderStatus.Filled, entryQty)
      const baseOrders = ocoOrders(
        fx.makeOcoIntent(entryQty, IntentState.Acknowledged, 'race-bracket', fx.entryIntent.intentId),
        'race',
        at,
        { status: OrderStatus.New, stopStatus: OrderStatus.PartiallyFilled },
      )
      const profit: Order = { ...baseOrders[0], parentBrokerOrderId: entry.brokerOrderId }
      const stop40: Order = {
        ...baseOrders[1],
        parentBrokerOrderId: entry.brokerOrderId,
        filledQuantityAtoms: shares(40).toString(),
      }
      const makePort = (r: ReconciliationPassResult, disposed: bigint, exitRequestedAt: string | null) =>
        Result.getOrThrow(
          decodeJevPortfolio({
            ...fx.makePortfolio(
              fx.makeRecon(r.brokerState.positionsObservedAt, r.brokerState.positions, [entry]),
              entryQty,
              disposed,
            ),
            brokerState: r.brokerState,
            protectionIntentIds: [fx.entryIntent.intentId],
            exitRequestedAt,
          }),
        ) as ReturnType<JevFixture['makePortfolio']>

      // Case A: broker rejects cancel (422 cancel race) -> PROTECTION_CANCEL_PENDING, no premature liquidation.
      const r1 = fx.makeRecon(at, [fx.makePosition(at, shares(60))], [entry, profit, stop40])
      const cancels: string[] = []
      const rejectError = new BrokerMutationError({
        operation: MutationOperation.Cancel,
        failure: MutationFailure.Rejected,
        outcome: MutationOutcome.Known,
        message: 'order already filled or pending cancel',
        brokerOrderId: stop40.brokerOrderId,
      })
      const rejected = await run(fx, {
        at,
        reconciliation: r1,
        protective: [fx.terminalEntry],
        cancels,
        cancelError: rejectError,
        portfolio: () => makePort(r1, shares(40), null),
      })
      expect(cancels).toEqual([`${fx.entryIntent.intentId}:${stop40.brokerOrderId}`])
      expect(rejected).toEqual(wait(at, 'PROTECTION_CANCEL_PENDING'))

      // Case B: race resolves as full fill (inventory=0, stop=Filled) -> Complete (no double sell).
      const fullRecon = fx.makeRecon(
        settledAt,
        [],
        [
          { ...entry, observedAt: settledAt },
          { ...profit, status: OrderStatus.Canceled, observedAt: settledAt },
          { ...stop40, status: OrderStatus.Filled, filledQuantityAtoms: entryQty.toString(), observedAt: settledAt },
        ],
      )
      expect(
        await run(fx, {
          at: settledAt,
          reconciliation: fullRecon,
          protective: [fx.terminalEntry],
        }),
      ).toEqual({ _tag: 'Step', step: { _tag: 'Complete', observedAt: settledAt } })

      // Case C: race resolves with additional partial fill (60 filled, 40 residual):
      // lagging position (60) waits; reconciled position (40) releases exact 40-share exitTarget.
      const stop60Canceled: Order = {
        ...stop40,
        status: OrderStatus.Canceled,
        filledQuantityAtoms: shares(60).toString(),
        observedAt: settledAt,
      }
      const laggingRecon = fx.makeRecon(
        settledAt,
        [fx.makePosition(settledAt, shares(60))],
        [
          { ...entry, observedAt: settledAt },
          { ...profit, status: OrderStatus.Canceled, observedAt: settledAt },
          stop60Canceled,
        ],
      )
      expect(
        await run(fx, {
          at: settledAt,
          reconciliation: laggingRecon,
          protective: [fx.terminalEntry],
          portfolio: () => makePort(laggingRecon, shares(40), at),
        }),
      ).toEqual(wait(settledAt, 'PROTECTION_AWAITING_RECONCILIATION'))

      const exactResidualRecon = fx.makeRecon(
        settledAt,
        [fx.makePosition(settledAt, shares(40))],
        [
          { ...entry, observedAt: settledAt },
          { ...profit, status: OrderStatus.Canceled, observedAt: settledAt },
          stop60Canceled,
        ],
      )
      const commits: Intent[] = []
      const ready = await run(fx, {
        at: settledAt,
        reconciliation: exactResidualRecon,
        protective: [fx.terminalEntry],
        commits,
        portfolio: () => makePort(exactResidualRecon, shares(60), at),
      })
      expect(commits).toEqual([])
      expect(ready).toMatchObject({
        _tag: 'Ready',
        exitTarget: { reason: JevExitReason.ProtectionReleased, symbols: [entry.symbol] },
      })
      if (ready._tag === 'Ready' && ready.exitTarget !== undefined) {
        const held = ready.exitTarget.evidence.portfolio
        expect(held.purpose).toBe(JevPurpose.Manage)
        if (held.purpose === JevPurpose.Manage) {
          const expectedSigned = (short ? -40n : 40n) * quantityScale
          expect(held.brokerState.positions.find((p) => p.symbol === entry.symbol)?.quantityAtoms).toBe(
            expectedSigned.toString(),
          )
        }
      }
    },
  )

  test.each([false, true])(
    'end-to-end gap-through recovery cancels wide-IEX bracket and releases residual once settled (short=%s)',
    async (short) => {
      const fx = await jevFixture(100, 100, short)
      const at = fx.baseAt
      const settledAt = after(at, 5_000)
      const qty = shares(100)
      const entry = fx.makeEntryOrder(at, OrderStatus.Filled, qty)
      const baseOrders = ocoOrders(
        fx.makeOcoIntent(qty, IntentState.Acknowledged, 'gap-bracket', fx.entryIntent.intentId),
        'gap',
        at,
        { status: OrderStatus.New, stopStatus: OrderStatus.Pending },
      )
      const profit: Order = { ...baseOrders[0], parentBrokerOrderId: entry.brokerOrderId }
      const stop: Order = { ...baseOrders[1], parentBrokerOrderId: entry.brokerOrderId }
      const stopPrice = Number(fx.plan.levels.stopPriceMicros) / 1_000_000
      const stopLimitMicros = BigInt(fx.plan.levels.stopLimitPriceMicros)
      const gappedMarkMicros = short ? stopLimitMicros + 500_000n : stopLimitMicros - 500_000n
      const gappedPosition = (observedAt: string): Position => {
        const pos = fx.makePosition(observedAt, qty)
        const signed = BigInt(pos.quantityAtoms)
        const value = (signed * gappedMarkMicros) / quantityScale
        return {
          ...pos,
          marketPriceMicros: gappedMarkMicros.toString(),
          marketValueMicros: value.toString(),
          unrealizedPnlMicros: (value - BigInt(pos.costBasisMicros)).toString(),
        }
      }
      const gapMarketData: IntradayMarketDataService = {
        check: Effect.void,
        verifyReference: () => Effect.die(new Error('unexpected verifyReference')),
        loadSnapshot: (query) =>
          Effect.sync(() => {
            const raw = makeIntradayMomentumTestSnapshot(
              fx.protocol,
              { ...query, archiveWatermarks: [] },
              { [entry.symbol]: 0 },
            )
            return streamingFixtureFromRaw(
              {
                ...raw,
                quotes: raw.quotes.map((quote) => ({
                  ...quote,
                  feed: 'iex' as const,
                  // Wide single-exchange quote: executable side blows past stopLimit; opposite side stays wide/zero.
                  bidPrice: short ? stopPrice - 1.5 : stopPrice - 1.5,
                  askPrice: short ? stopPrice + 1.5 : stopPrice + 1.5,
                  bidSize: short ? 0 : 200,
                  askSize: short ? 200 : 0,
                  eventAt: at,
                  ingestedAt: at,
                })),
              },
              query,
            ).snapshot
          }),
      }
      const gappedFx = { ...fx, marketData: gapMarketData }
      const recon = fx.makeRecon(at, [gappedPosition(at)], [entry, profit, stop])
      const cancels: string[] = []
      const commits: Intent[] = []
      const makePort = (r: ReconciliationPassResult, exitRequestedAt: string | null) =>
        Result.getOrThrow(
          decodeJevPortfolio({
            ...fx.makePortfolio(
              fx.makeRecon(r.brokerState.positionsObservedAt, r.brokerState.positions, [entry]),
              qty,
              0n,
            ),
            brokerState: r.brokerState,
            protectionIntentIds: [fx.entryIntent.intentId],
            exitRequestedAt,
          }),
        ) as ReturnType<JevFixture['makePortfolio']>

      // Step 1: gap-through confirmed by fresh IEX executable side + broker consolidated mark -> cancels protection.
      const cancelStep = await run(gappedFx, {
        at,
        reconciliation: recon,
        protective: [fx.terminalEntry],
        cancels,
        commits,
        portfolio: () => makePort(recon, null),
      })
      expect(commits).toEqual([])
      expectCancellation(cancelStep, cancels, profit, at)

      // Step 2: after cancel settles with 0 fills, Ready with ProtectionReleased targeting exact 100-share position.
      const settledRecon = fx.makeRecon(
        settledAt,
        [gappedPosition(settledAt)],
        [
          { ...entry, observedAt: settledAt },
          { ...profit, status: OrderStatus.Canceled, observedAt: settledAt },
          { ...stop, status: OrderStatus.Canceled, observedAt: settledAt },
        ],
      )
      const ready = await run(gappedFx, {
        at: settledAt,
        reconciliation: settledRecon,
        protective: [fx.terminalEntry],
        commits,
        portfolio: () => makePort(settledRecon, at),
      })
      expect(commits).toEqual([])
      expect(ready).toMatchObject({
        _tag: 'Ready',
        exitTarget: { reason: JevExitReason.ProtectionReleased, symbols: [entry.symbol] },
      })
    },
  )
})
