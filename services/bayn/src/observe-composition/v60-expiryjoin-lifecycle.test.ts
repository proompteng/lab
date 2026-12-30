import { describe, expect, test } from 'bun:test'
import { Cause, Effect, Exit, Option, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { orderRequestBody } from '../broker/alpaca-mutations/decisions'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import {
  AssetClass,
  AssetExchange,
  BrokerRead,
  OrderClass,
  OrderCollection,
  OrderSide as BrokerOrderSide,
  OrderStatus as BrokerOrderStatus,
  OrderType as BrokerOrderType,
  PositionSide,
  TimeInForce as BrokerTimeInForce,
  TradeActivityType,
  accountConfigurationObservationSchemaVersion,
  accountConfigurationObservationSource,
  type Account as BrokerAccount,
  type BrokerReadShape,
  type FillActivity,
  type Order as BrokerOrder,
  type Position as BrokerPosition,
  type ReadResult,
} from '../broker/alpaca/model'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import { AutonomousCycleSchema, CycleState, CycleTerminalReason } from '../cycle/model'
import { makeInitialCycle } from '../cycle/store/decisions'
import {
  BrokerAccess,
  grantedCapitalAuthority,
  makeExecutionAuthority,
  type ExecutionCapitalLimits,
} from '../execution/authority'
import {
  brokerAssetFixture,
  cachedBrokerStateFixture,
  submissionProjectionFixture,
} from '../execution/broker-state-cache.fixture'
import {
  AccountStatus,
  Authority,
  IntentState,
  KillState,
  OrderSide,
  OrderStatus,
  OrderType,
  ReconciliationStatus,
  TerminalOutcome,
  TimeInForce,
  isBracketProtection,
  isOcoProtection,
  isStopProtection,
  type Intent,
  type NativeProtection,
  type Order,
  type Position,
} from '../execution/contracts'
import { decideRecoverySuccess } from '../execution/coordinator-decisions'
import { defaultAdaptiveStopCollarPolicy } from '../execution/exit-pricing'
import { decidePositionProtection } from '../execution/position-protection'
import { planExecutionIntent, type StoredIntent } from '../execution/intents/domain'
import {
  executionCapitalLimitsFromPolicy,
  validateExecutionBrokerSubmitSnapshot,
} from '../execution/mutation-authority'
import { MutationEventType, type MutationEvent } from '../execution/mutations/model'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { authorizeFinalBrokerSubmit, type ExecutionProgramDependencies } from '../execution/runtime-program'
import { canonicalHashV1Result } from '../hash'
import { decideJevEntry } from '../jev/decision'
import { jevPendingEntryBoundaryCrossed } from '../jev/entry-invalidation'
import { jevSignalDueAtMs, jevSignalIntervalMs } from '../jev/observation-query'
import { JevPositionStore, JevPurpose, decodeJevPortfolio } from '../jev/portfolio'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document } from '../jev/protocol'
import { compileJevEntry, jevPricingQuery } from '../jev/runtime'
import {
  TRIPLE_RISK_FLAGS,
  buildAndDecodeExecutionDoc,
  buildBatchResultForFixture,
  makeScaleFixture,
} from '../jev/xenon-risk.test-support'
import { IntradaySnapshotPurpose, type IntradayMarketDataService } from '../market-data/intraday/model'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import { quantityScale } from '../quantity'
import type { ReconciliationPassResult } from '../reconciler'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { normalizeSnapshot } from '../reconciliation/broker-normalization'
import type { ExecutionDecisionDocument } from '../shadow-decision-contract'

type RiskDecision = ExecutionDecisionDocument['deltaRisk'][number]['evaluation']['decision']
import { makeJevStrategyRuntime } from '../strategy'
import { isShortExitPlan } from '../strategy/funded-exit-plan'
import { isProtectedEntryTarget } from '../strategy/runtime-decision'
import { withFixtureIntentStore, withFixtureMutationStore } from '../testing/execution-stores.test-support'
import { makeJevMarketTestSnapshot } from '../testing/jev-market-fixture'
import { provenance } from '../testing/runtime-fixtures'
import { fixtureStreamingReference, streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { currentUtcInstant, utcInstantFromEpochMillis } from '../time'
import {
  decideExecutionIntentTerminalDisposition,
  decideExecutionPhaseCompletion,
  executionSubmitExpiresAt,
} from './mutation-decisions'
import {
  effectiveEntryOrderExpiresAt,
  prepareExpiredEntryCancellation,
  prepareMutationIntent,
} from './mutation-intent-interpreter'
import { advancePositionProtection } from './position-protection-interpreter'

const MAX_BROKER_AGE_MS = 60_000
const TEST_ASSET_ID = '30000000-0000-4000-8000-000000000001'
const unexpected = () => Effect.die(new Error('unexpected test call'))

const makeReadResult = <A>(value: A, observedAt: string, requestId: string): ReadResult<A> => ({
  value,
  evidence: {
    requestId,
    status: 200,
    contentHash: Result.getOrThrow(canonicalHashV1Result(value)),
    observedAt,
  },
})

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

const cancelAcceptedFor = (intent: Intent, brokerOrderId: string, occurredAt: string): MutationEvent => ({
  schemaVersion: 'bayn.paper-mutation-event.v1',
  eventId: 'c'.repeat(64),
  mutationId: 'd'.repeat(64),
  intentId: intent.intentId,
  sequence: 2,
  operation: MutationOperation.Cancel,
  eventType: MutationEventType.CancelAccepted,
  requestHash: Result.getOrThrow(canonicalHashV1Result({ brokerOrderId })),
  consistencyDelayMs: 1_000,
  brokerOrderId,
  occurredAt,
})

const makeScenario = async (
  options?: Parameters<typeof makeScaleFixture>[0] & { readonly preferSide?: 'LONG' | 'SHORT' },
) => {
  const { preferSide: _preferSide, ...scaleOptions } = options ?? {}
  const fx = makeScaleFixture(scaleOptions)
  const isV60 = (scaleOptions.protocolDocument ?? candidateJevProtocolV60Document) === candidateJevProtocolV60Document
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
  return { fx, decision, compiled, document, strategy, policy, cycle, authority, planned, pricingSnapshot }
}

const makeReconciliationAt = (
  document: ExecutionDecisionDocument,
  sessionDate: `${number}-${number}-${number}`,
  evaluatedAt: string,
  orders: readonly Order[],
  positions: readonly Position[] = [],
  protectionGroups?: ReconciliationPassResult['protectionGroups'],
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
  const sortedOrders = orders.toSorted((left, right) =>
    left.brokerOrderId < right.brokerOrderId ? -1 : left.brokerOrderId > right.brokerOrderId ? 1 : 0,
  )
  const account = {
    schemaVersion: 'bayn.paper-account-snapshot.v2' as const,
    accountId,
    status: AccountStatus.Active,
    currency: 'USD' as const,
    cashMicros: '93005280000',
    equityMicros: '93005280000',
    buyingPowerMicros: '372021120000',
    cryptoFeeTier: null,
    observedAt: evaluatedAt,
  }
  const baseState = {
    schemaVersion: 'bayn.broker-state.v2' as const,
    account,
    positions,
    positionsObservedAt: evaluatedAt,
    orders: sortedOrders,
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
    ...(protectionGroups === undefined ? {} : { protectionGroups }),
  }
}

const makeBracketBrokerAccount = (accountId: string, observedAt: string): BrokerAccount => ({
  id: accountId,
  status: 'ACTIVE' as BrokerAccount['status'],
  currency: 'USD',
  cashMicros: '93005280000',
  cashReportingQuantumMicros: '1',
  equityMicros: '93005280000',
  lastEquityMicros: '93005280000',
  shortingEnabled: true,
  cryptoStatus: null,
  cryptoFeeTier: null,
  nonMarginableBuyingPowerMicros: '372021120000',
  buyingPowerMicros: '372021120000',
  accountBlocked: false,
  tradingBlocked: false,
  tradeSuspendedByUser: false,
  observedAt,
})

const makeBracketFixture = (params: {
  readonly accountId: string
  readonly intent: Intent
  readonly protection: Extract<NativeProtection, { readonly _tag: 'Bracket' | 'EquityShortBracket' }>
  readonly createdAt: string
  readonly observedAt: string
  readonly shares: bigint
  readonly filled: bigint
  readonly status: BrokerOrderStatus
  readonly legStatuses?: readonly [BrokerOrderStatus, BrokerOrderStatus]
  readonly omitLegs?: readonly ('profit' | 'stop')[]
  readonly includeCanceledAt?: boolean
}) => {
  const {
    accountId,
    intent,
    protection,
    createdAt,
    observedAt,
    shares,
    filled,
    status,
    legStatuses = [BrokerOrderStatus.Held, BrokerOrderStatus.Held],
    omitLegs = [],
    includeCanceledAt = false,
  } = params
  const short = protection._tag === 'EquityShortBracket'
  const entrySide = short ? BrokerOrderSide.Sell : BrokerOrderSide.Buy
  const exitSide = short ? BrokerOrderSide.Buy : BrokerOrderSide.Sell
  const qtyAtoms = (shares * quantityScale).toString()
  const filledAtoms = (filled * quantityScale).toString()
  const parentId = '11111111-1111-4111-8111-111111111111'
  const profitId = '22222222-2222-4222-8222-222222222222'
  const stopId = '33333333-3333-4333-8333-333333333333'
  const baseOrder = {
    accountId,
    assetId: TEST_ASSET_ID,
    symbol: intent.symbol,
    assetClass: AssetClass.UsEquity,
    quantityAtoms: qtyAtoms,
    timeInForce: BrokerTimeInForce.Day,
    orderClass: OrderClass.Bracket,
    extendedHours: false,
    createdAt,
    submittedAt: createdAt,
    updatedAt: observedAt,
    observedAt,
  } as const
  const profit: BrokerOrder = {
    ...baseOrder,
    brokerOrderId: profitId,
    parentBrokerOrderId: parentId,
    clientOrderId: `${intent.clientOrderId}-tp`,
    side: exitSide,
    orderType: BrokerOrderType.Limit,
    limitPriceMicros: protection.profitLimitPriceMicros,
    filledQuantityAtoms: '0',
    status: legStatuses[0],
  }
  const stop: BrokerOrder = {
    ...baseOrder,
    brokerOrderId: stopId,
    parentBrokerOrderId: parentId,
    clientOrderId: `${intent.clientOrderId}-sl`,
    side: exitSide,
    orderType: BrokerOrderType.StopLimit,
    stopPriceMicros: protection.stopPriceMicros,
    limitPriceMicros: protection.stopLimitPriceMicros,
    filledQuantityAtoms: '0',
    status: legStatuses[1],
  }
  const legs = [profit, stop]
  const parent: BrokerOrder = {
    ...baseOrder,
    brokerOrderId: parentId,
    clientOrderId: intent.clientOrderId,
    side: entrySide,
    orderType: BrokerOrderType.Limit,
    limitPriceMicros: intent.limitPriceMicros,
    filledQuantityAtoms: filledAtoms,
    status,
    ...(filled > 0n ? { filledAveragePriceMicros: intent.limitPriceMicros } : {}),
    ...(includeCanceledAt ? { canceledAt: observedAt } : {}),
    legs,
  }
  const standalone = (order: BrokerOrder): BrokerOrder => {
    const { parentBrokerOrderId: _p, legs: _l, ...rest } = order
    return rest
  }
  const openRows: BrokerOrder[] = []
  if (status !== BrokerOrderStatus.Filled && status !== BrokerOrderStatus.Canceled) {
    openRows.push(standalone(parent))
  }
  for (const leg of legs) {
    const role = leg.orderType === BrokerOrderType.Limit ? 'profit' : 'stop'
    if (
      !omitLegs.includes(role) &&
      leg.status !== BrokerOrderStatus.Filled &&
      leg.status !== BrokerOrderStatus.Canceled
    ) {
      openRows.push(standalone(leg))
    }
  }
  const fills: readonly FillActivity[] =
    filled === 0n
      ? []
      : [
          {
            accountId,
            activityId: '20260904150000000::44444444-4444-4444-8444-444444444444',
            brokerOrderId: parentId,
            symbol: intent.symbol,
            side: entrySide,
            quantityAtoms: filledAtoms,
            cumulativeQuantityAtoms: filledAtoms,
            leavesQuantityAtoms: ((shares - filled) * quantityScale).toString(),
            priceAtoms: (BigInt(intent.limitPriceMicros) * 1_000n).toString(),
            transactionTime: createdAt,
            orderStatus: status,
            type: filled === shares ? TradeActivityType.Fill : TradeActivityType.PartialFill,
          },
        ]
  const signedQty = short ? -filled * quantityScale : filled * quantityScale
  const notional = ((short ? -1n : 1n) * filled * BigInt(intent.limitPriceMicros)).toString()
  const positions: readonly BrokerPosition[] =
    filled === 0n
      ? []
      : [
          {
            accountId,
            assetId: TEST_ASSET_ID,
            symbol: intent.symbol,
            exchange: AssetExchange.Nasdaq,
            assetClass: AssetClass.UsEquity,
            side: short ? PositionSide.Short : PositionSide.Long,
            quantityAtoms: signedQty.toString(),
            averageEntryPriceMicros: intent.limitPriceMicros,
            costBasisMicros: notional,
            marketPriceMicros: intent.limitPriceMicros,
            marketValueMicros: notional,
            unrealizedPnlMicros: '0',
            observedAt,
          },
        ]
  const read: BrokerReadShape = {
    account: Effect.sync(() => makeReadResult(makeBracketBrokerAccount(accountId, observedAt), observedAt, 'acct')),
    accountConfiguration: Effect.sync(() =>
      makeReadResult(
        {
          schemaVersion: accountConfigurationObservationSchemaVersion,
          source: accountConfigurationObservationSource,
          requestHash: '1'.repeat(64),
          fractionalTrading: false,
          observedAt,
          normalizedResponseHash: '2'.repeat(64),
        },
        observedAt,
        'cfg',
      ),
    ),
    positions: Effect.sync(() => makeReadResult(positions, observedAt, 'pos')),
    orders: (query) =>
      Effect.sync(() =>
        makeReadResult(query?.status === OrderCollection.Open ? openRows : [parent], observedAt, 'orders'),
      ),
    fillActivities: () => Effect.sync(() => makeReadResult({ items: fills }, observedAt, 'fills')),
    feeActivities: () => Effect.sync(() => makeReadResult({ items: [] }, observedAt, 'fees')),
    orderById: () => unexpected(),
    orderByClientId: () => Effect.sync(() => makeReadResult(parent, observedAt, 'by-client')),
    assetBySymbol: () => unexpected(),
    marketCalendar: () => unexpected(),
  }
  return { parent, profit, stop, fills, positions, read }
}

const makeLiquidationSource = (
  fx: ReturnType<typeof makeScaleFixture>,
  symbol: string,
  observedAt: string,
  bidPrice: number,
  askPrice: number,
  overrides?: {
    readonly bidSize?: number
    readonly askSize?: number
    readonly quoteEventAt?: string
    readonly quoteIngestedAt?: string
    readonly tradePrice?: number
    readonly tradeEventAt?: string
  },
) => {
  const query = Result.getOrThrow(
    jevPricingQuery(fx.draft, fx.protocol, fx.calendar, observedAt, [symbol], IntradaySnapshotPurpose.Liquidation),
  )
  const raw = makeJevMarketTestSnapshot(fx.protocol, { ...query, archiveWatermarks: [] }, { [symbol]: 0.02 }, 10)
  const eventAt = overrides?.quoteEventAt ?? observedAt
  const ingestedAt = overrides?.quoteIngestedAt ?? eventAt
  const snapshot = streamingFixtureFromRaw(
    {
      ...raw,
      quotes: raw.quotes.map((quote) => ({
        ...quote,
        eventAt,
        ingestedAt,
        bidPrice,
        askPrice,
        bidSize: overrides?.bidSize ?? 5_000,
        askSize: overrides?.askSize ?? 5_000,
      })),
      trades:
        overrides?.tradePrice === undefined
          ? []
          : raw.trades.map((trade) => ({
              ...trade,
              eventAt: overrides.tradeEventAt ?? observedAt,
              ingestedAt: overrides.tradeEventAt ?? observedAt,
              price: overrides.tradePrice!,
            })),
    },
    query,
  ).snapshot
  return {
    manifest: snapshot.manifest,
    rows: Result.getOrThrow(persistIntradayRecordRows(snapshot)),
  }
}

const withPatchedRiskExpiry = (base: Awaited<ReturnType<typeof makeScenario>>, riskExpiresAt: string) => {
  const cutoffAt = base.cycle.window.submissionCutoffAt
  const risk0 = base.document.deltaRisk[0]!
  const { decisionId: _ignoredDecisionId, ...decision0Material } = risk0.evaluation.decision
  const nextDecisionMaterial = {
    ...decision0Material,
    expiresAt: riskExpiresAt,
  }
  const nextDecisionId = Result.getOrThrow(canonicalHashV1Result(nextDecisionMaterial))
  const nextRisk0 = {
    ...risk0,
    evaluation: {
      ...risk0.evaluation,
      decision: {
        ...nextDecisionMaterial,
        decisionId: nextDecisionId,
      },
    },
  }
  const { contentHash: _ignoredContentHash, ...docBody } = base.document
  const updatedBody = {
    ...docBody,
    submissionCutoffAt: cutoffAt,
    expiresAt: cutoffAt,
    deltaRisk: [nextRisk0, ...base.document.deltaRisk.slice(1)],
  }
  const document: ExecutionDecisionDocument = {
    ...updatedBody,
    contentHash: Result.getOrThrow(canonicalHashV1Result(updatedBody)),
  }
  const cycle = Schema.decodeUnknownSync(AutonomousCycleSchema)({
    ...base.cycle,
    bindings: { ...base.cycle.bindings, decisionHash: document.contentHash },
  })
  return { ...base, document, cycle }
}

const makeMutationAuth = (scenario: Awaited<ReturnType<typeof makeScenario>>) => {
  const identity = Result.getOrThrow(
    makeBrokerIdentity({
      schemaVersion: 'bayn.broker-identity.v2',
      provider: BrokerProvider.Alpaca,
      environment: BrokerEnvironment.Sandbox,
      accountId: scenario.document.bindings.accountId,
    }),
  )
  const auth = Result.getOrThrow(
    makeExecutionAuthority({
      brokerIdentity: identity,
      brokerAccess: BrokerAccess.Mutation,
      capitalAuthority: grantedCapitalAuthority(scenario.document.bindings.authorityGenerationHash),
      strategy: {
        name: 'jev',
        behaviorHash: '2'.repeat(64),
        parameterHash: '3'.repeat(64),
        parameterSchemaVersion: scenario.fx.protocol.schemaVersion,
      },
      observedAt: scenario.document.createdAt,
    }),
  )
  if (auth.brokerAccess !== BrokerAccess.Mutation) throw new Error('Expected mutation authority')
  return auth
}

const makeWriterFenceDeps = (input: {
  readonly scenario: Awaited<ReturnType<typeof makeScenario>>
  readonly intent: Intent
  readonly decision: RiskDecision
  readonly observedAt: string
  readonly submitExpiresAt: string
  readonly account?: BrokerAccount
  readonly shortable?: boolean
  readonly easyToBorrow?: boolean
  readonly noShorting?: boolean
  readonly borrowObservedAt?: string
}): { readonly deps: ExecutionProgramDependencies; readonly getPosts: () => number } => {
  let posts = 0
  const accountId = input.scenario.document.bindings.accountId
  const account = input.account ?? makeBracketBrokerAccount(accountId, input.observedAt)
  const stored: StoredIntent = {
    intent: { ...input.intent, state: IntentState.IoStarted, riskDecisionId: input.decision.decisionId },
    decision: input.decision,
    stateVersion: 2,
    updatedAt: input.scenario.document.createdAt,
  }
  const borrowAt = input.borrowObservedAt ?? input.observedAt
  const assetBase = brokerAssetFixture(input.intent.symbol, borrowAt)
  const brokerRead: BrokerReadShape = submissionProjectionFixture({
    account: Effect.succeed(makeReadResult({ ...account, observedAt: borrowAt }, borrowAt, 'acct')),
    accountConfiguration: Effect.succeed(
      makeReadResult(
        {
          schemaVersion: accountConfigurationObservationSchemaVersion,
          source: accountConfigurationObservationSource,
          requestHash: '1'.repeat(64),
          fractionalTrading: false,
          noShorting: input.noShorting ?? false,
          shortingEnabled: account.shortingEnabled ?? true,
          observedAt: borrowAt,
          normalizedResponseHash: '2'.repeat(64),
        } as never,
        borrowAt,
        'cfg',
      ),
    ),
    assetBySymbol: () =>
      Effect.succeed(
        makeReadResult(
          {
            ...assetBase,
            equityShort: {
              marginable: true,
              shortable: input.shortable ?? true,
              easyToBorrow: input.easyToBorrow ?? true,
            },
          },
          borrowAt,
          'asset',
        ),
      ),
    positions: Effect.succeed(makeReadResult([], input.observedAt, 'pos')),
    orders: () => Effect.succeed(makeReadResult([], input.observedAt, 'orders')),
    orderById: () => unexpected(),
    orderByClientId: () => unexpected(),
    feeActivities: () => unexpected(),
    fillActivities: () => unexpected(),
    marketCalendar: () => unexpected(),
  })
  const deps: ExecutionProgramDependencies = {
    brokerStateCache: {
      record: () => Effect.void,
      invalidate: Effect.void,
      take: () => Effect.succeed(cachedBrokerStateFixture(account, [], [])),
    },
    verifyBrokerStateVersion: () => Effect.succeed(null),
    brokerRead,
    brokerMutation: {
      submit: () =>
        Effect.sync(() => {
          posts += 1
          throw new Error('unexpected direct submit')
        }),
      cancel: () => unexpected(),
    },
    intentStore: {
      read: () => Effect.succeed(Option.some(stored)),
    } as unknown as ExecutionProgramDependencies['intentStore'],
    mutationStore: {
      authorizeSubmit: () => Effect.void,
    } as unknown as ExecutionProgramDependencies['mutationStore'],
    writerFence: { check: Effect.void, transaction: (effect) => effect },
    riskPolicy: input.scenario.policy,
    readFinalExecutionRiskContext: () =>
      Effect.succeed({
        dailyTradedNotionalMicros: '0',
        dayStartEquityMicros: account.lastEquityMicros,
        peakEquityMicros: account.lastEquityMicros,
        committedXenonTripleRisk: true,
      }),
    persistedCapitalGrants: {
      lockForSubmit: () => Effect.die('research PAPER mandate has no persisted grant'),
      read: () => Effect.die('unused'),
    },
    currentUtcInstant: Effect.succeed(input.observedAt),
    entrySubmitExpiresAt: input.submitExpiresAt,
    closeSubmitExpiresAt: input.submitExpiresAt,
  }
  return { deps, getPosts: () => posts }
}

describe('V60 expiryjoin integrated validity limit and partial-fill recovery', () => {
  test('1. stricter independent rollover expiry governs commit, submit, writer fence, and expired cancellation while preserving V59', async () => {
    const base = await makeScenario({ minute: 60 })
    const entryTarget = base.document.strategyDecision
    if (!isProtectedEntryTarget(entryTarget)) throw new Error('Expected protected entry target')
    const rangeEndMs = Date.parse(String(entryTarget.evidence.observation.manifest['rangeEndAt']))
    const rolloverAt = utcInstantFromEpochMillis(jevSignalDueAtMs(rangeEndMs + jevSignalIntervalMs, base.fx.protocol))
    // Make risk decision expiry strictly LATER than the 1m signal-window rollover while keeping the cycle's valid submissionCutoffAt.
    const looseRiskExpiryAt = utcInstantFromEpochMillis(Date.parse(rolloverAt) + 15_000)
    const looseCutoffAt = base.cycle.window.submissionCutoffAt
    const s = withPatchedRiskExpiry(base, looseRiskExpiryAt)
    const intent = s.planned[0]!
    const riskDecision = s.document.deltaRisk[0]!.evaluation.decision

    expect(rolloverAt < looseRiskExpiryAt).toBe(true)
    expect(looseRiskExpiryAt < looseCutoffAt).toBe(true)
    expect(effectiveEntryOrderExpiresAt(s.document, looseCutoffAt, riskDecision.expiresAt)).toBe(rolloverAt)
    expect(executionSubmitExpiresAt(looseCutoffAt, riskDecision.expiresAt)).toBe(looseRiskExpiryAt)

    const input = {
      accountId: s.document.bindings.accountId,
      authorityGenerationHash: s.document.bindings.authorityGenerationHash,
      mutationPhase: 'ENTRY' as const,
    }
    const beforeRolloverAt = utcInstantFromEpochMillis(Date.parse(rolloverAt) - 500)
    const beforeRecon = makeReconciliationAt(s.document, s.fx.sessionDate, beforeRolloverAt, [])
    const approvedRecord: StoredIntent = {
      intent: { ...intent, state: IntentState.Approved, riskDecisionId: riskDecision.decisionId },
      decision: riskDecision,
      stateVersion: 1,
      updatedAt: s.document.createdAt,
    }

    // Before rollover: SUBMIT carries the stricter rolloverAt deadline (not looseRiskExpiryAt).
    const submitStep = await Effect.runPromise(
      prepareMutationIntent(
        input,
        { executionModel: s.fx.protocol.executionModel },
        s.policy,
        s.cycle,
        s.document,
        Effect.succeed(beforeRecon),
        true,
        false,
        {
          now: Effect.succeed(beforeRolloverAt),
          readFacts: () =>
            Effect.succeed({
              snapshot: {
                contentHash: s.document.bindings.snapshotContentHash,
                finalizedAt: s.document.bindings.snapshotFinalizedAt,
              },
              reconciliation: beforeRecon,
              authority: beforeRecon.riskContext.authority!,
              evaluatedAt: beforeRolloverAt,
            }),
          restrictAuthority: () => Effect.die('unexpected authority restriction'),
        },
      ).pipe(
        withFixtureIntentStore({ read: () => Effect.succeed(Option.some(approvedRecord)) }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
      ),
    )
    expect(submitStep).toEqual({
      _tag: 'Execute',
      action: 'SUBMIT',
      intentId: intent.intentId,
      observedAt: beforeRolloverAt,
      submitExpiresAt: rolloverAt,
    })

    // Final writer fence blocks transmission AT rolloverAt even though riskDecision.expiresAt is 15s later.
    const auth = makeMutationAuth(s)
    const { deps: fenceDeps } = makeWriterFenceDeps({
      scenario: s,
      intent,
      decision: riskDecision,
      observedAt: rolloverAt,
      submitExpiresAt: rolloverAt,
    })
    let transmitted = 0
    const fenceExit = await Effect.runPromiseExit(
      authorizeFinalBrokerSubmit(
        auth,
        { ...intent, state: IntentState.Approved, riskDecisionId: riskDecision.decisionId },
        Effect.sync(() => {
          transmitted += 1
        }),
        fenceDeps,
      ),
    )
    expect(transmitted).toBe(0)
    expect(Exit.isFailure(fenceExit) && Cause.squash(fenceExit.cause)).toMatchObject({
      _tag: 'ExecutionWindowExpired',
      expiresAt: rolloverAt,
      observedAt: rolloverAt,
    })

    // At rolloverAt: uncommitted intent blocks BEFORE durable commit or reconciliation.
    let commits = 0
    const uncommittedBlock = await Effect.runPromise(
      prepareMutationIntent(
        input,
        { executionModel: s.fx.protocol.executionModel },
        s.policy,
        s.cycle,
        s.document,
        Effect.die('must not reconcile'),
        true,
        false,
        {
          now: Effect.succeed(rolloverAt),
          readFacts: () => Effect.die('must not read facts before pre-commit block'),
          restrictAuthority: () => Effect.die('must not restrict authority on pre-commit block'),
        },
      ).pipe(
        withFixtureIntentStore({
          read: () => Effect.succeed(Option.none()),
          commit: () =>
            Effect.sync(() => {
              commits += 1
              throw new Error('expired uncommitted V60 entry must not commit')
            }),
        }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
      ),
    )
    expect(commits).toBe(0)
    expect(uncommittedBlock).toEqual({
      _tag: 'Block',
      reason: CycleTerminalReason.Risk,
      observedAt: rolloverAt,
    })

    // At rolloverAt: committed Approved intent blocks without emitting SUBMIT.
    const atRolloverRecon = makeReconciliationAt(s.document, s.fx.sessionDate, rolloverAt, [])
    const approvedBlock = await Effect.runPromise(
      prepareMutationIntent(
        input,
        { executionModel: s.fx.protocol.executionModel },
        s.policy,
        s.cycle,
        s.document,
        Effect.succeed(atRolloverRecon),
        true,
        false,
        {
          now: Effect.succeed(rolloverAt),
          readFacts: () =>
            Effect.succeed({
              snapshot: {
                contentHash: s.document.bindings.snapshotContentHash,
                finalizedAt: s.document.bindings.snapshotFinalizedAt,
              },
              reconciliation: atRolloverRecon,
              authority: atRolloverRecon.riskContext.authority!,
              evaluatedAt: rolloverAt,
            }),
          restrictAuthority: () => Effect.die('unexpected authority restriction'),
        },
      ).pipe(
        withFixtureIntentStore({ read: () => Effect.succeed(Option.some(approvedRecord)) }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
      ),
    )
    expect(approvedBlock).toEqual({
      _tag: 'Block',
      reason: CycleTerminalReason.Risk,
      observedAt: rolloverAt,
    })

    // Confirmed expired unmatched remainder (0 fills, wholly held legs) at rolloverAt:
    // isolated expired-entry cancel and allowSubmit=false, allowCancel=true both CANCEL; RecoveryOnly (allowCancel=false) waits.
    const ackRecord: StoredIntent = {
      intent: { ...intent, state: IntentState.Acknowledged, riskDecisionId: riskDecision.decisionId },
      decision: riskDecision,
      stateVersion: 2,
      updatedAt: s.document.createdAt,
    }
    const submitEvent = acceptedSubmitFor(intent, '11111111-1111-4111-8111-111111111111', s.document.createdAt)
    const protection = intent.protection
    if (!isBracketProtection(protection)) throw new Error('Expected bracket protection')
    const unfilledBracket = makeBracketFixture({
      accountId: s.document.bindings.accountId,
      intent,
      protection,
      createdAt: s.document.createdAt,
      observedAt: rolloverAt,
      shares: BigInt(intent.quantityAtoms) / quantityScale,
      filled: 0n,
      status: BrokerOrderStatus.New,
    })
    const isolatedCancel = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(rolloverAt))
        return yield* prepareExpiredEntryCancellation(
          input,
          s.cycle,
          s.document,
          yield* currentUtcInstant,
          MAX_BROKER_AGE_MS,
          2,
        )
      }).pipe(
        withFixtureIntentStore({ read: () => Effect.succeed(Option.some(ackRecord)) }),
        withFixtureMutationStore({
          latest: (_id, op) => Effect.succeed(op === MutationOperation.Submit ? submitEvent : undefined),
        }),
        Effect.provideService(BrokerRead, unfilledBracket.read),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(isolatedCancel).toMatchObject({
      _tag: 'Execute',
      action: 'CANCEL',
      intentId: intent.intentId,
      observedAt: rolloverAt,
    })

    const openOrder: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId: s.document.bindings.accountId,
      brokerOrderId: '11111111-1111-4111-8111-111111111111',
      clientOrderId: intent.clientOrderId,
      intentId: intent.intentId,
      symbol: intent.symbol,
      side: intent.side,
      orderType: intent.orderType,
      timeInForce: intent.timeInForce,
      quantityAtoms: intent.quantityAtoms,
      filledQuantityAtoms: '0',
      limitPriceMicros: intent.limitPriceMicros,
      status: OrderStatus.New,
      observedAt: rolloverAt,
    }
    const openRecon = makeReconciliationAt(s.document, s.fx.sessionDate, rolloverAt, [openOrder])
    const runWithCancelFlag = (allowCancel: boolean) =>
      Effect.runPromise(
        prepareMutationIntent(
          input,
          { executionModel: s.fx.protocol.executionModel },
          s.policy,
          s.cycle,
          s.document,
          Effect.succeed(openRecon),
          false,
          false,
          {
            now: Effect.succeed(rolloverAt),
            readFacts: () =>
              Effect.succeed({
                snapshot: {
                  contentHash: s.document.bindings.snapshotContentHash,
                  finalizedAt: s.document.bindings.snapshotFinalizedAt,
                },
                reconciliation: openRecon,
                authority: openRecon.riskContext.authority!,
                evaluatedAt: rolloverAt,
              }),
            restrictAuthority: () => Effect.die('unexpected authority restriction'),
          },
          allowCancel,
        ).pipe(
          withFixtureIntentStore({ read: () => Effect.succeed(Option.some(ackRecord)) }),
          withFixtureMutationStore({
            latest: (_id, op) => Effect.succeed(op === MutationOperation.Submit ? submitEvent : undefined),
          }),
        ),
      )
    expect(await runWithCancelFlag(true)).toEqual({
      _tag: 'Execute',
      action: 'CANCEL',
      intentId: intent.intentId,
      observedAt: rolloverAt,
    })
    expect(await runWithCancelFlag(false)).toEqual({
      _tag: 'Wait',
      observedAt: rolloverAt,
      waitReason: 'intent-nonterminal',
    })

    // V59 control preserves executionSubmitExpiresAt without the V60 rollover cap.
    const v59 = await makeScenario({ minute: 60, protocolDocument: candidateJevProtocolV59Document })
    const v59RiskExpiry = utcInstantFromEpochMillis(Date.parse(rolloverAt) + 15_000)
    const v59Patched = withPatchedRiskExpiry(v59, v59RiskExpiry)
    expect(
      effectiveEntryOrderExpiresAt(
        v59Patched.document,
        v59Patched.cycle.window.submissionCutoffAt,
        v59Patched.document.deltaRisk[0]!.evaluation.decision.expiresAt,
      ),
    ).toBe(v59RiskExpiry)
  })

  test('2. resolved entry-invalidation enforces executable-side chase, rejects inverted tight quotes, spares wide IEX stubs, and isolates non-P2 grace-minute plans', async () => {
    // Wide-IEX observation (spread > 15bp) with fresh trade at default 100.20 (matching rawBars) -> obsAnchor is 'fresh-trade'.
    const p2 = await makeScenario({ minute: 60, initialHalfSpreadUsd: 0.25 })
    const longSym = p2.decision.selectedSymbols.find((sym) => !isShortExitPlan(p2.decision.exitPolicy.plans[sym]!))!
    expect(longSym).toBeDefined()
    const obsTradePrice = p2.fx.snapshot.trades.findLast((t) => t.symbol === longSym)?.price
    expect(obsTradePrice).toBeDefined()
    const anchor = obsTradePrice!
    const checkAt = utcInstantFromEpochMillis(Date.parse(p2.decision.decidedAt) + 1_000)

    // Midpoint is +6bp (<= 10bp), ask is +11bp (> 10bp) with 10bp spread (tight <= 15bp):
    // executable-side chase MUST invalidate LONG.
    const execChaseSource = makeLiquidationSource(
      p2.fx,
      longSym,
      checkAt,
      Number((anchor * 1.0001).toFixed(2)),
      Number((anchor * 1.0011).toFixed(2)),
    )
    expect(
      Result.getOrThrow(jevPendingEntryBoundaryCrossed(p2.decision, longSym, checkAt, checkAt, execChaseSource)),
    ).toBe(true)

    // Midpoint +4bp and ask +9bp (<= 10bp): executable-side chase passes.
    const execPassSource = makeLiquidationSource(
      p2.fx,
      longSym,
      checkAt,
      Number((anchor * 0.9999).toFixed(2)),
      Number((anchor * 1.0009).toFixed(2)),
    )
    expect(
      Result.getOrThrow(jevPendingEntryBoundaryCrossed(p2.decision, longSym, checkAt, checkAt, execPassSource)),
    ).toBe(false)

    // Inverted ingestedAt < eventAt on a chased tight quote must be ignored as a tight-quote anchor (no false cancel).
    const invertedQuoteSource = makeLiquidationSource(
      p2.fx,
      longSym,
      checkAt,
      Number((anchor * 1.0012).toFixed(2)),
      Number((anchor * 1.0014).toFixed(2)),
      {
        quoteEventAt: checkAt,
        quoteIngestedAt: utcInstantFromEpochMillis(Date.parse(checkAt) - 500),
      },
    )
    expect(
      Result.getOrThrow(jevPendingEntryBoundaryCrossed(p2.decision, longSym, checkAt, checkAt, invertedQuoteSource)),
    ).toBe(false)

    // Wide IEX stub post-ack (>15bp spread) with no fresh trade must NOT false-cancel (no MISSING_DRIFT_ANCHOR).
    const wideStubNoTrade = makeLiquidationSource(
      p2.fx,
      longSym,
      checkAt,
      Number((anchor - 0.5).toFixed(2)),
      Number((anchor + 0.5).toFixed(2)),
    )
    expect(
      Result.getOrThrow(jevPendingEntryBoundaryCrossed(p2.decision, longSym, checkAt, checkAt, wideStubNoTrade)),
    ).toBe(false)

    // Non-P2 (F3_W1A) grace-minute plan must NOT false-cancel on originating signal-bar close reversal.
    // P2 midday plan with the same originating signal-bar reversal MUST cancel.
    const f3 = await makeScenario({
      minute: 2,
      closeAtMinute: (_sym, min, close) => (min === 1 ? 100.1 : close),
    })
    const f3Sym = f3.decision.selectedSymbols[0]!
    const f3Plan = f3.decision.exitPolicy.plans[f3Sym]!
    const f3Quote = f3.fx.snapshot.latestQuotes[f3Sym]!
    const f3Short = isShortExitPlan(f3Plan)
    expect(f3Short).toBe(true)
    const f3CheckAt = utcInstantFromEpochMillis(Date.parse(f3.decision.decidedAt) + 1_000)
    // Shift +5bp from observation quote (100.20 -> 100.25): within 10bp of obs, +15bp adverse vs minute-1 bar close (100.10).
    const f3CheckSource = makeLiquidationSource(
      f3.fx,
      f3Sym,
      f3CheckAt,
      Number((f3Quote.bidPrice + 0.05).toFixed(2)),
      Number((f3Quote.askPrice + 0.05).toFixed(2)),
    )
    const coldF3 = JSON.parse(JSON.stringify(f3.decision)) as typeof f3.decision
    expect(Result.getOrThrow(jevPendingEntryBoundaryCrossed(coldF3, f3Sym, f3CheckAt, f3CheckAt, f3CheckSource))).toBe(
      false,
    )

    // P2 midday plan (minute 60, originating bar 60 close = 100.28, obs quote = 100.20 -> -8bp passes compileJevEntry).
    // Post-ack quote at 100.15 (-5bp from obs, -13bp from originating bar close) MUST trigger SIGNAL_BAR_REVERSAL.
    const p2Grace = await makeScenario({
      minute: 60,
      closeAtMinute: (_sym, min, close) => (min === 60 ? 100.28 : close),
    })
    const p2GraceSym = p2Grace.decision.selectedSymbols.find(
      (sym) => !isShortExitPlan(p2Grace.decision.exitPolicy.plans[sym]!),
    )!
    expect(p2GraceSym).toBeDefined()
    const p2GraceQuote = p2Grace.fx.snapshot.latestQuotes[p2GraceSym]!
    const p2GraceCheckAt = utcInstantFromEpochMillis(Date.parse(p2Grace.decision.decidedAt) + 1_000)
    const p2GraceSource = makeLiquidationSource(
      p2Grace.fx,
      p2GraceSym,
      p2GraceCheckAt,
      Number((p2GraceQuote.bidPrice - 0.05).toFixed(2)),
      Number((p2GraceQuote.askPrice - 0.05).toFixed(2)),
    )
    const coldP2Grace = JSON.parse(JSON.stringify(p2Grace.decision)) as typeof p2Grace.decision
    expect(
      Result.getOrThrow(
        jevPendingEntryBoundaryCrossed(coldP2Grace, p2GraceSym, p2GraceCheckAt, p2GraceCheckAt, p2GraceSource),
      ),
    ).toBe(true)
  })

  test.each([
    {
      label: 'LONG Bracket -> OCO',
      minute: 60,
      wantShort: false,
      collarRangeBps: 24,
      collarSpreadBps: 4,
      expectedCollarBps: 18,
    },
    {
      label: 'SHORT EquityShortBracket -> EquityShortOco',
      minute: 60,
      wantShort: true,
      collarRangeBps: 10,
      collarSpreadBps: 40,
      expectedCollarBps: 35,
    },
  ] as const)(
    '3. $label partial fill past rollover cancels unmatched remainder and arms adaptive collar sized to exact filled quantity',
    async ({ minute, wantShort, collarRangeBps, collarSpreadBps, expectedCollarBps }) => {
      const base = await makeScenario({
        minute,
        ...(wantShort ? { decliningP2: true, decliningStart: 100.6, quotePriceUsd: 100.0 } : {}),
      })
      const entryIntent = base.planned[0]!
      const protection = entryIntent.protection
      if (!isBracketProtection(protection)) throw new Error('Expected bracket protection')
      const actualShort = protection._tag === 'EquityShortBracket'
      expect(actualShort).toBe(wantShort)

      const entryTarget = base.document.strategyDecision
      if (!isProtectedEntryTarget(entryTarget)) throw new Error('Expected protected entry target')
      const rangeEndMs = Date.parse(String(entryTarget.evidence.observation.manifest['rangeEndAt']))
      const rolloverAt = utcInstantFromEpochMillis(jevSignalDueAtMs(rangeEndMs + jevSignalIntervalMs, base.fx.protocol))
      const t1 = rolloverAt
      const t2 = utcInstantFromEpochMillis(Date.parse(rolloverAt) + 1_000)
      const t3 = utcInstantFromEpochMillis(Date.parse(rolloverAt) + 2_000)

      const totalShares = BigInt(entryIntent.quantityAtoms) / quantityScale
      const filledShares = totalShares > 2n ? 2n : 1n
      expect(totalShares).toBeGreaterThan(filledShares)

      const submitEvent = acceptedSubmitFor(
        entryIntent,
        '11111111-1111-4111-8111-111111111111',
        base.document.createdAt,
      )
      const ackEntry: StoredIntent = {
        intent: {
          ...entryIntent,
          state: IntentState.Acknowledged,
          riskDecisionId: base.document.deltaRisk[0]!.evaluation.decision.decisionId,
        },
        decision: base.document.deltaRisk[0]!.evaluation.decision,
        stateVersion: 2,
        updatedAt: base.document.createdAt,
      }
      const partial = makeBracketFixture({
        accountId: base.document.bindings.accountId,
        intent: entryIntent,
        protection,
        createdAt: base.document.createdAt,
        observedAt: t1,
        shares: totalShares,
        filled: filledShares,
        status: BrokerOrderStatus.PartiallyFilled,
        omitLegs: ['profit', 'stop'],
      })
      const input = {
        accountId: base.document.bindings.accountId,
        authorityGenerationHash: base.document.bindings.authorityGenerationHash,
        mutationPhase: 'ENTRY' as const,
      }

      // Isolated expired-entry cancel MUST refuse a partially filled entry.
      const isolated = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(t1))
          return yield* prepareExpiredEntryCancellation(input, base.cycle, base.document, t1, MAX_BROKER_AGE_MS, 2)
        }).pipe(
          withFixtureIntentStore({ read: () => Effect.succeed(Option.some(ackEntry)) }),
          withFixtureMutationStore({
            latest: (_id, op) => Effect.succeed(op === MutationOperation.Submit ? submitEvent : undefined),
          }),
          Effect.provideService(BrokerRead, partial.read),
          Effect.provide(TestClock.layer()),
        ),
      )
      expect(isolated).toBeUndefined()

      // Full reconciliation path emits CANCEL for unmatched remainder even when allowSubmit=false, allowCancel=true.
      const partialNormalized = Result.getOrThrow(
        normalizeSnapshot(
          {
            account: makeReadResult(makeBracketBrokerAccount(base.document.bindings.accountId, t1), t1, 'acct'),
            positions: makeReadResult(partial.positions, t1, 'pos'),
            history: {
              orders: { rows: [makeReadResult(partial.parent, t1, 'ord')], observedAt: t1 },
              fills: partial.fills.map((value) => makeReadResult(value, t1, 'fill')),
              fees: [],
            },
          },
          [
            {
              intentId: entryIntent.intentId,
              clientOrderId: entryIntent.clientOrderId,
              symbol: entryIntent.symbol,
              quantityAtoms: entryIntent.quantityAtoms,
              protection,
            },
          ],
        ),
      )
      const partialRecon = makeReconciliationAt(
        base.document,
        base.fx.sessionDate,
        t1,
        partialNormalized.orderEvents.map((e) => e.order),
        partialNormalized.positions.positions.map((e) => e.position),
        partialNormalized.protectionGroups,
      )
      const cancelRemainder = await Effect.runPromise(
        prepareMutationIntent(
          input,
          { executionModel: base.fx.protocol.executionModel },
          base.policy,
          base.cycle,
          base.document,
          Effect.succeed(partialRecon),
          false,
          false,
          {
            now: Effect.succeed(t1),
            readFacts: () =>
              Effect.succeed({
                snapshot: {
                  contentHash: base.document.bindings.snapshotContentHash,
                  finalizedAt: base.document.bindings.snapshotFinalizedAt,
                },
                reconciliation: partialRecon,
                authority: partialRecon.riskContext.authority!,
                evaluatedAt: t1,
              }),
            restrictAuthority: () => Effect.die('unexpected authority restriction'),
          },
          true,
        ).pipe(
          withFixtureIntentStore({ read: () => Effect.succeed(Option.some(ackEntry)) }),
          withFixtureMutationStore({
            latest: (_id, op) => Effect.succeed(op === MutationOperation.Submit ? submitEvent : undefined),
          }),
        ),
      )
      expect(cancelRemainder).toEqual({
        _tag: 'Execute',
        action: 'CANCEL',
        intentId: entryIntent.intentId,
        observedAt: t1,
      })

      // Broker confirms canceled remainder with exact filled quantity F.
      const canceled = makeBracketFixture({
        accountId: base.document.bindings.accountId,
        intent: entryIntent,
        protection,
        createdAt: base.document.createdAt,
        observedAt: t3,
        shares: totalShares,
        filled: filledShares,
        status: BrokerOrderStatus.Canceled,
        legStatuses: [BrokerOrderStatus.Canceled, BrokerOrderStatus.Canceled],
        includeCanceledAt: true,
      })
      const cancelEvent = cancelAcceptedFor(entryIntent, canceled.parent.brokerOrderId, t2)
      const recovered = decideRecoverySuccess(
        entryIntent,
        MutationOperation.Cancel,
        cancelEvent,
        makeReadResult(canceled.parent, t3, 'recover-cancel'),
        submitEvent,
      )
      expect(recovered._tag).toBe('RecoveryFound')
      if (recovered._tag === 'RecoveryFound') {
        expect(recovered.terminalOutcome).toBe(TerminalOutcome.Canceled)
      }

      const canceledNormalized = Result.getOrThrow(
        normalizeSnapshot(
          {
            account: makeReadResult(makeBracketBrokerAccount(base.document.bindings.accountId, t3), t3, 'acct'),
            positions: makeReadResult(canceled.positions, t3, 'pos'),
            history: {
              orders: { rows: [makeReadResult(canceled.parent, t3, 'ord')], observedAt: t3 },
              fills: canceled.fills.map((value) => makeReadResult(value, t3, 'fill')),
              fees: [],
            },
          },
          [
            {
              intentId: entryIntent.intentId,
              clientOrderId: entryIntent.clientOrderId,
              symbol: entryIntent.symbol,
              quantityAtoms: entryIntent.quantityAtoms,
              protection,
            },
          ],
        ),
      )
      const terminalEntry: StoredIntent = {
        ...ackEntry,
        intent: { ...ackEntry.intent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Canceled },
        stateVersion: 4,
        updatedAt: t3,
      }
      const disposition = decideExecutionIntentTerminalDisposition({
        phase: 'ENTRY',
        intent: terminalEntry.intent,
        acceptedBrokerOrderId: canceled.parent.brokerOrderId,
        orders: canceledNormalized.orderEvents.map((e) => e.order),
      })
      expect(disposition).toBe('PARTIAL_FILL_LIMIT')

      // Stale reconciliation before terminal timestamp must wait.
      expect(
        decideExecutionPhaseCompletion(
          'ENTRY',
          base.document.createdAt,
          [
            {
              state: IntentState.Terminal,
              terminalOutcome: TerminalOutcome.Canceled,
              updatedAt: t3,
              terminalDisposition: disposition,
            },
          ],
          {
            status: ReconciliationStatus.Exact,
            reconciledAt: t2,
            accountingExact: true,
            unknownMutationCount: 0,
            unknownOrderCount: 0,
            openPositionCount: 1,
          },
        ),
      ).toEqual({ _tag: 'Wait', reason: 'reconciliation-not-later' })

      // Fresh exact reconciliation -> advancePositionProtection arms resized OCO/EquityShortOco with adaptive collar
      // sized to exact filled quantity F (not original N).
      const finalRecon = makeReconciliationAt(
        base.document,
        base.fx.sessionDate,
        t3,
        canceledNormalized.orderEvents.map((e) => e.order),
        canceledNormalized.positions.positions.map((e) => e.position),
        canceledNormalized.protectionGroups,
      )
      const entryMid = Number(entryIntent.limitPriceMicros) / 1_000_000
      const protectionMarketData: IntradayMarketDataService = {
        check: Effect.void,
        loadSnapshot: (query) =>
          Effect.sync(() => {
            const raw = makeJevMarketTestSnapshot(
              base.fx.protocol,
              { ...query, archiveWatermarks: [] },
              { [entryIntent.symbol]: 0.02 },
              10,
            )
            return streamingFixtureFromRaw(
              {
                ...raw,
                quotes: raw.quotes.map((q) => ({
                  ...q,
                  eventAt: query.observedAt,
                  ingestedAt: query.observedAt,
                  bidPrice: Number((entryMid - 0.01).toFixed(2)),
                  askPrice: Number((entryMid + 0.01).toFixed(2)),
                  bidSize: 5_000,
                  askSize: 5_000,
                })),
              },
              query,
            ).snapshot
          }),
        verifyReference: fixtureStreamingReference,
      }
      const makeManagePortfolio = (recon: ReconciliationPassResult, protectionIntentIds: readonly string[]) => {
        const { schemaVersion: _schemaVersion, ...portfolioBrokerState } =
          recon.brokerState as typeof recon.brokerState & {
            readonly schemaVersion?: unknown
          }
        const decoded = Result.getOrThrow(
          decodeJevPortfolio({
            purpose: JevPurpose.Manage,
            brokerState: { ...portfolioBrokerState, unknownOrderCount: 0 as const },
            entryDecisionHash: base.document.contentHash,
            exitPolicy: entryTarget.exitPolicy,
            protectionIntentIds: [...protectionIntentIds],
            exitRequestedAt: null,
            profitExitRequested: false,
            entryIntentIds: [entryIntent.intentId],
            entryFills: canceledNormalized.fillEvents.map((e) => e.fill),
            entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
            protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
          }),
        )
        if (decoded.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
        return decoded
      }
      let committedProtection: Intent | undefined
      let committedRisk: RiskDecision | undefined
      const armResult = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(t3))
          return yield* advancePositionProtection({
            input: {
              accountId: base.document.bindings.accountId,
              authorityGenerationHash: base.document.bindings.authorityGenerationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy: base.strategy,
              intradayMarketData: protectionMarketData,
            },
            cycle: base.cycle,
            document: base.document,
            protocol: base.fx.protocol,
            policy: base.policy,
            reconciliation: finalRecon,
            capability: { _tag: 'Mutation', executionProgram: { cancelProtectionOrder: unexpected } as never },
            closeDue: false,
            closeExpiresAt: base.cycle.window.executionCloseAt,
            adaptiveStopCollar: {
              policy: defaultAdaptiveStopCollarPolicy,
              priorBarRangeBps: collarRangeBps,
              displayedSpreadBps: collarSpreadBps,
            },
          })
        }).pipe(
          withFixtureIntentStore({
            read: (id) => Effect.succeed(id === entryIntent.intentId ? Option.some(terminalEntry) : Option.none()),
            protectionForCycle: () => Effect.succeed([terminalEntry]),
            commitClosing: (planned, risk) =>
              Effect.sync(() => {
                committedProtection = planned
                committedRisk = risk
                return {
                  record: {
                    intent: { ...planned, state: IntentState.Approved, riskDecisionId: risk.decisionId },
                    decision: risk,
                    stateVersion: 1,
                    updatedAt: t3,
                  },
                  deduplicated: false,
                }
              }),
          }),
          withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
          Effect.provideService(JevPositionStore, {
            read: () => Effect.succeed(makeManagePortfolio(finalRecon, [])),
          }),
          Effect.provide(TestClock.layer()),
        ),
      )
      expect(committedProtection).toBeDefined()
      if (committedProtection === undefined) throw new Error('Expected committed protection intent')
      expect(committedProtection.quantityAtoms).toBe((filledShares * quantityScale).toString())
      expect(committedProtection.side).toBe(actualShort ? OrderSide.Buy : OrderSide.Sell)
      expect(isOcoProtection(committedProtection.protection)).toBe(true)
      expect(committedProtection.protection?._tag).toBe(actualShort ? 'EquityShortOco' : 'Oco')
      const ocoProtection = committedProtection.protection!
      if (!isOcoProtection(ocoProtection)) throw new Error('Expected OCO protection')
      const stopMicros = BigInt(ocoProtection.stopPriceMicros)
      const stopLimitMicros = BigInt(ocoProtection.stopLimitPriceMicros)
      const adverseMicros = actualShort ? stopLimitMicros - stopMicros : stopMicros - stopLimitMicros
      expect(adverseMicros).toBeGreaterThan(0n)
      // Adaptive collar matches expected bps (volatility 18bp or spread-capped 35bp), quantized outward.
      expect(adverseMicros * 10_000n).toBeLessThanOrEqual(stopMicros * BigInt(expectedCollarBps + 1))
      expect(adverseMicros * 10_000n).toBeGreaterThanOrEqual(stopMicros * BigInt(expectedCollarBps - 1))
      expect(armResult).toEqual({
        _tag: 'Step',
        step: {
          _tag: 'Execute',
          action: 'SUBMIT',
          intentId: committedProtection.intentId,
          observedAt: t3,
          submitExpiresAt: base.cycle.window.executionCloseAt,
        },
      })

      // Invalid adaptive collar policy fails closed instead of widening silently.
      const invalidCollar = await Effect.runPromiseExit(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(t3))
          return yield* advancePositionProtection({
            input: {
              accountId: base.document.bindings.accountId,
              authorityGenerationHash: base.document.bindings.authorityGenerationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy: base.strategy,
              intradayMarketData: protectionMarketData,
            },
            cycle: base.cycle,
            document: base.document,
            protocol: base.fx.protocol,
            policy: base.policy,
            reconciliation: finalRecon,
            capability: { _tag: 'Mutation', executionProgram: { cancelProtectionOrder: unexpected } as never },
            closeDue: false,
            closeExpiresAt: base.cycle.window.executionCloseAt,
            adaptiveStopCollar: {
              policy: { ...defaultAdaptiveStopCollarPolicy, minCollarBps: 25, baseCollarBps: 8 },
              priorBarRangeBps: collarRangeBps,
              displayedSpreadBps: collarSpreadBps,
            },
          })
        }).pipe(
          withFixtureIntentStore({
            read: (id) => Effect.succeed(id === entryIntent.intentId ? Option.some(terminalEntry) : Option.none()),
            protectionForCycle: () => Effect.succeed([terminalEntry]),
            commitClosing: () => Effect.die('invalid adaptive collar must not commit'),
          }),
          withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
          Effect.provideService(JevPositionStore, {
            read: () => Effect.succeed(makeManagePortfolio(finalRecon, [])),
          }),
          Effect.provide(TestClock.layer()),
        ),
      )
      expect(Exit.isFailure(invalidCollar)).toBe(true)

      // Steady-state armed protection:
      // (a) Static DB-sealed collar stays held (JEV_POSITION_HELD) even when adaptiveStopCollar context changes or is omitted.
      // (b) Direct decidePositionProtection stays PROTECTED at the DB-sealed adaptive collar and cancels on broker drift.
      // (Note: decodeJevPortfolio still enforces plan.levels.stopLimitPriceMicros for Manage open orders; see final report.)
      const staticPlan = entryTarget.exitPolicy.plans[entryIntent.symbol]!
      const sealedStaticStop: Order = {
        schemaVersion: 'bayn.order.v3',
        accountId: base.document.bindings.accountId,
        brokerOrderId: 'armed-stop-1',
        clientOrderId: `${committedProtection.clientOrderId}-sl`,
        intentId: committedProtection.intentId,
        symbol: committedProtection.symbol,
        side: committedProtection.side,
        orderType: OrderType.StopLimit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: committedProtection.quantityAtoms,
        filledQuantityAtoms: '0',
        stopPriceMicros: staticPlan.levels.stopPriceMicros,
        limitPriceMicros: staticPlan.levels.stopLimitPriceMicros,
        status: OrderStatus.New,
        observedAt: t3,
      }
      const sealedStaticProfit: Order = {
        ...sealedStaticStop,
        brokerOrderId: 'armed-profit-1',
        clientOrderId: `${committedProtection.clientOrderId}-tp`,
        orderType: OrderType.Limit,
        limitPriceMicros: staticPlan.levels.profitLimitPriceMicros,
      }
      delete (sealedStaticProfit as { stopPriceMicros?: string }).stopPriceMicros
      if (committedRisk === undefined) throw new Error('Expected committed risk decision')
      const armedRecord: StoredIntent = {
        intent: {
          ...committedProtection,
          protection: { ...ocoProtection, stopLimitPriceMicros: staticPlan.levels.stopLimitPriceMicros },
          state: IntentState.Acknowledged,
          riskDecisionId: committedRisk.decisionId,
        },
        decision: committedRisk,
        stateVersion: 2,
        updatedAt: t3,
      }
      const armedRecon = makeReconciliationAt(
        base.document,
        base.fx.sessionDate,
        t3,
        [...canceledNormalized.orderEvents.map((e) => e.order), sealedStaticStop, sealedStaticProfit],
        canceledNormalized.positions.positions.map((e) => e.position),
        canceledNormalized.protectionGroups,
      )
      for (const adaptiveStopCollar of [
        { policy: defaultAdaptiveStopCollarPolicy, priorBarRangeBps: 20, displayedSpreadBps: 50 },
        undefined,
      ] as const) {
        const steadyState = await Effect.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(Date.parse(t3))
            return yield* advancePositionProtection({
              input: {
                accountId: base.document.bindings.accountId,
                authorityGenerationHash: base.document.bindings.authorityGenerationHash,
                reconciliationIntervalMs: 30_000,
                reconciliationPassTimeoutMs: 30_000,
                strategy: base.strategy,
                intradayMarketData: protectionMarketData,
              },
              cycle: base.cycle,
              document: base.document,
              protocol: base.fx.protocol,
              policy: base.policy,
              reconciliation: armedRecon,
              capability: { _tag: 'Mutation', executionProgram: { cancelProtectionOrder: unexpected } as never },
              closeDue: false,
              closeExpiresAt: base.cycle.window.executionCloseAt,
              ...(adaptiveStopCollar === undefined ? {} : { adaptiveStopCollar }),
            })
          }).pipe(
            withFixtureIntentStore({
              read: (id) => Effect.succeed(id === entryIntent.intentId ? Option.some(terminalEntry) : Option.none()),
              protectionForCycle: () => Effect.succeed([terminalEntry, armedRecord]),
              commitClosing: () => Effect.die('sealed armed collar must not rearm'),
            }),
            withFixtureMutationStore({
              latest: (_id, op) =>
                Effect.succeed(
                  op === MutationOperation.Submit
                    ? acceptedSubmitFor(committedProtection!, 'armed-stop-1', t3)
                    : undefined,
                ),
            }),
            Effect.provideService(JevPositionStore, {
              read: () => Effect.succeed(makeManagePortfolio(armedRecon, [committedProtection!.intentId])),
            }),
            Effect.provide(TestClock.layer()),
          ),
        )
        expect(steadyState._tag).toBe('Step')
        if (steadyState._tag === 'Step') {
          expect(steadyState.step._tag).toBe('Wait')
          if (steadyState.step._tag === 'Wait') {
            expect(steadyState.step.waitReason).toBe('JEV_POSITION_HELD')
          }
        }
      }

      const filledAtoms = filledShares * quantityScale
      const signedFilledAtoms = actualShort ? -filledAtoms : filledAtoms
      const adaptivePrices = { ...staticPlan.levels, stopLimitPriceMicros: ocoProtection.stopLimitPriceMicros }
      expect(
        decidePositionProtection({
          plan: staticPlan,
          prices: adaptivePrices,
          entry: { _tag: 'Settled' },
          quantityAtoms: signedFilledAtoms,
          protection: {
            _tag: 'Armed',
            intentId: committedProtection.intentId,
            method: 'OCO',
            quantityAtoms: filledAtoms,
            stopPriceMicros: stopMicros,
            stopLimitPriceMicros: stopLimitMicros,
            profitLimitPriceMicros: BigInt(ocoProtection.profitLimitPriceMicros),
          },
          exitDue: false,
          fillAnchored: false,
          observedAt: t3,
        }),
      ).toEqual({ _tag: 'Wait', reason: 'PROTECTED' })
      expect(
        decidePositionProtection({
          plan: staticPlan,
          prices: adaptivePrices,
          entry: { _tag: 'Settled' },
          quantityAtoms: signedFilledAtoms,
          protection: {
            _tag: 'Armed',
            intentId: committedProtection.intentId,
            method: 'OCO',
            quantityAtoms: filledAtoms,
            stopPriceMicros: stopMicros,
            stopLimitPriceMicros: actualShort ? stopLimitMicros + 50_000n : stopLimitMicros - 50_000n,
            profitLimitPriceMicros: BigInt(ocoProtection.profitLimitPriceMicros),
          },
          exitDue: false,
          fillAnchored: false,
          observedAt: t3,
        }),
      ).toEqual({ _tag: 'CancelProtection', intentId: committedProtection.intentId })
      expect(isStopProtection(committedProtection.protection)).toBe(false)
    },
  )

  test('4. borrow vs side enforcement at final submission: opening short requires fresh easy-to-borrow; long and short cover ignore borrow', async () => {
    const base = await makeScenario({ minute: 60, decliningP2: true, decliningStart: 100.6, quotePriceUsd: 100.0 })
    const shortIntent = base.planned[0]!
    expect(shortIntent.protection?._tag).toBe('EquityShortBracket')
    const auth = makeMutationAuth(base)
    const limits: ExecutionCapitalLimits = executionCapitalLimitsFromPolicy(base.policy)
    const observedAt = base.document.createdAt
    const staleBorrowAt = utcInstantFromEpochMillis(Date.parse(observedAt) - 16_000)

    const runGuard = (params: {
      readonly intent: Intent
      readonly closeOnly: boolean
      readonly shortable: boolean
      readonly easyToBorrow: boolean
      readonly noShorting: boolean
      readonly borrowAt?: string
      readonly positions?: readonly BrokerPosition[]
    }) => {
      const account = makeBracketBrokerAccount(base.document.bindings.accountId, params.borrowAt ?? observedAt)
      const asset = {
        ...brokerAssetFixture(params.intent.symbol, params.borrowAt ?? observedAt),
        equityShort: {
          marginable: true,
          shortable: params.shortable,
          easyToBorrow: params.easyToBorrow,
        },
      }
      return validateExecutionBrokerSubmitSnapshot(
        auth,
        limits,
        params.intent,
        {
          asset,
          shortConfiguration: {
            schemaVersion: accountConfigurationObservationSchemaVersion,
            source: accountConfigurationObservationSource,
            requestHash: '1'.repeat(64),
            fractionalTrading: false,
            noShorting: params.noShorting,
            shortingEnabled: account.shortingEnabled ?? true,
            observedAt: params.borrowAt ?? observedAt,
            normalizedResponseHash: '2'.repeat(64),
          } as never,
          account,
          positions: params.positions ?? [],
          openOrders: [],
          accountObservedAt: params.borrowAt ?? observedAt,
          positionsObservedAt: observedAt,
          ordersObservedAt: observedAt,
          positionsConfirmedAt: observedAt,
          ordersConfirmedAt: observedAt,
        },
        observedAt,
        {
          closeOnly: params.closeOnly,
          maximumCryptoEntryTakerFeeBps: null,
          maxBrokerStateAgeMs: base.policy.maxBrokerStateAgeMs,
          maxNetExposureMicros: base.policy.maxNetExposureMicros,
          currentDailyTradedNotionalMicros: '0',
          maxDailyTradedNotionalMicros: null,
          dayStartEquityMicros: account.lastEquityMicros,
          peakEquityMicros: account.lastEquityMicros,
          maxDrawdownMicros: base.policy.maxDrawdownMicros,
          regularEquityCloseAt: base.cycle.window.executionCloseAt,
          riskPolicySchemaVersion: base.policy.schemaVersion,
          committedXenonTripleRisk: true,
        },
      )
    }

    // Opening SHORT passes only with fresh shortable + easyToBorrow + noShorting=false.
    expect(
      Result.isSuccess(
        runGuard({ intent: shortIntent, closeOnly: false, shortable: true, easyToBorrow: true, noShorting: false }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        runGuard({ intent: shortIntent, closeOnly: false, shortable: true, easyToBorrow: false, noShorting: false }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        runGuard({ intent: shortIntent, closeOnly: false, shortable: false, easyToBorrow: true, noShorting: false }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        runGuard({ intent: shortIntent, closeOnly: false, shortable: true, easyToBorrow: true, noShorting: true }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        runGuard({
          intent: shortIntent,
          closeOnly: false,
          shortable: true,
          easyToBorrow: true,
          noShorting: false,
          borrowAt: staleBorrowAt,
        }),
      ),
    ).toBe(true)

    // Unprotected opening SELL fails closed.
    const { protection: _omitted, ...unprotectedSell } = shortIntent
    expect(
      Result.isFailure(
        runGuard({
          intent: unprotectedSell,
          closeOnly: false,
          shortable: true,
          easyToBorrow: true,
          noShorting: false,
        }),
      ),
    ).toBe(true)

    // Opening LONG ignores shortable=false and easyToBorrow=false.
    const longBase = await makeScenario({ minute: 60 })
    const longIntent = longBase.planned[0]!
    expect(longIntent.side).toBe(OrderSide.Buy)
    expect(
      Result.isSuccess(
        runGuard({ intent: longIntent, closeOnly: false, shortable: false, easyToBorrow: false, noShorting: true }),
      ),
    ).toBe(true)

    // Closing SHORT cover (BUY closeOnly) ignores borrow revocation completely.
    const shortQtyAtoms = shortIntent.quantityAtoms
    const shortCoverIntent: Intent = {
      ...shortIntent,
      side: OrderSide.Buy,
      protection: undefined as never,
    }
    delete (shortCoverIntent as { protection?: NativeProtection }).protection
    expect(
      Result.isSuccess(
        runGuard({
          intent: shortCoverIntent,
          closeOnly: true,
          shortable: false,
          easyToBorrow: false,
          noShorting: true,
          positions: [
            {
              accountId: base.document.bindings.accountId,
              assetId: TEST_ASSET_ID,
              symbol: shortIntent.symbol,
              exchange: AssetExchange.Nasdaq,
              assetClass: AssetClass.UsEquity,
              side: PositionSide.Short,
              quantityAtoms: `-${shortQtyAtoms}`,
              averageEntryPriceMicros: shortIntent.limitPriceMicros,
              costBasisMicros: `-${shortIntent.notionalLimitMicros}`,
              marketPriceMicros: shortIntent.limitPriceMicros,
              marketValueMicros: `-${shortIntent.notionalLimitMicros}`,
              unrealizedPnlMicros: '0',
              observedAt,
            },
          ],
        }),
      ),
    ).toBe(true)
  })

  test('5. deterministic causal comparison: expiryjoin blocks late rollover submits and executable-side chases while keeping valid control fills', async () => {
    const base = await makeScenario({ minute: 60, initialHalfSpreadUsd: 0.25 })
    const entryTarget = base.document.strategyDecision
    if (!isProtectedEntryTarget(entryTarget)) throw new Error('Expected protected entry target')
    const sym = entryTarget.selectedSymbols[0]!
    const anchor = base.fx.snapshot.trades.findLast((t) => t.symbol === sym)!.price
    const rangeEndMs = Date.parse(String(entryTarget.evidence.observation.manifest['rangeEndAt']))
    const rolloverAt = utcInstantFromEpochMillis(jevSignalDueAtMs(rangeEndMs + jevSignalIntervalMs, base.fx.protocol))
    const withinWindowAt = utcInstantFromEpochMillis(Date.parse(base.decision.decidedAt) + 1_000)
    const looseRiskExpiryAt = utcInstantFromEpochMillis(Date.parse(rolloverAt) + 15_000)
    const looseCutoffAt = base.cycle.window.submissionCutoffAt
    const s = withPatchedRiskExpiry(base, looseRiskExpiryAt)
    const riskExpiry = s.document.deltaRisk[0]!.evaluation.decision.expiresAt

    const cases = [
      {
        name: 'valid-in-window-control',
        at: withinWindowAt,
        bid: Number((anchor * 0.9999).toFixed(2)),
        ask: Number((anchor * 1.0005).toFixed(2)),
        afterCostReturnBps: +22,
        expectBlocked: false,
      },
      {
        name: 'late-post-rollover-submit',
        at: rolloverAt,
        bid: Number((anchor * 0.9999).toFixed(2)),
        ask: Number((anchor * 1.0005).toFixed(2)),
        afterCostReturnBps: -19,
        expectBlocked: true,
      },
      {
        name: 'wide-to-tight-executable-chase',
        at: withinWindowAt,
        bid: Number((anchor * 1.0001).toFixed(2)),
        ask: Number((anchor * 1.0011).toFixed(2)),
        afterCostReturnBps: -14,
        expectBlocked: true,
      },
    ] as const

    let beforeBps = 0
    let afterBps = 0
    for (const c of cases) {
      const preFixAllowed = c.at < executionSubmitExpiresAt(looseCutoffAt, riskExpiry)
      const postFixExpired = c.at >= effectiveEntryOrderExpiresAt(s.document, looseCutoffAt, riskExpiry)
      const source = makeLiquidationSource(s.fx, sym, c.at, c.bid, c.ask)
      const postFixInvalidated = Result.getOrThrow(jevPendingEntryBoundaryCrossed(s.decision, sym, c.at, c.at, source))
      const blocked = postFixExpired || postFixInvalidated
      expect(blocked).toBe(c.expectBlocked)
      beforeBps += preFixAllowed ? c.afterCostReturnBps : 0
      afterBps += blocked ? 0 : c.afterCostReturnBps
    }
    expect(beforeBps).toBe(-11)
    expect(afterBps).toBe(22)
  })
})
