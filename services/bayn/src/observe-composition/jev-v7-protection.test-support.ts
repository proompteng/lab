import { Effect, Result, Schema } from 'effect'

import { makeCycleExecutionPolicyFromModel } from '../cycle/construction'
import { AutonomousCycleSchema, CycleState, type AutonomousCycle } from '../cycle/model'
import {
  Authority,
  IntentState,
  KillState,
  OrderSide,
  OrderStatus,
  OrderType,
  ReconciliationStatus,
  RiskOutcome,
  RiskDecisionSchema,
  TimeInForce,
  type Intent,
  type Order,
  type Position,
} from '../execution/contracts'
import { planExecutionIntent } from '../execution/intents/domain'
import { legacyRiskDecisionSchemaVersion, legacyRiskStateSchemaVersion } from '../execution/legacy-wire'
import { makeExecutionRiskPolicy } from '../execution/risk-policy'
import { bindCycleExecutionSession } from '../execution-session'
import { canonicalHashV1Result } from '../hash'
import { nativeJevFixture } from '../jev/native.test-support'
import { JevPurpose, decodeJevPortfolio } from '../jev/portfolio'
import { shortNativeEntryFixture } from '../jev/short-entry.test-support'
import type { IntradayMarketDataService } from '../market-data/intraday/model'
import { quantityScale } from '../quantity'
import type { ReconciliationPassResult } from '../reconciler'
import { reconciledStateHash } from '../reconciliation/broker-model'
import type { Policy } from '../risk'
import type { ExecutionDecisionDocument } from '../shadow-decision-contract'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { utcInstantFromEpochMillis } from '../time'

export const buildJevV7Fixture = async (params: {
  readonly symbol: 'NFLX' | 'INTC'
  readonly short: boolean
  readonly totalShares: number
  readonly partialShares: bigint
  readonly accountId?: string
}) => {
  const { symbol, short, totalShares, partialShares } = params
  const accountId = params.accountId ?? (short ? 'jev-v7-intc-short-acct' : 'jev-v7-nflx-long-acct')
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
  const entryProtection = {
    _tag: short ? 'EquityShortBracket' : 'Bracket',
    stopPriceMicros: plan.levels.stopPriceMicros,
    stopLimitPriceMicros: plan.levels.stopLimitPriceMicros,
    profitLimitPriceMicros: plan.levels.profitLimitPriceMicros,
  } as const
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

  const entryDecision = Schema.decodeUnknownSync(RiskDecisionSchema)({
    schemaVersion: legacyRiskDecisionSchemaVersion,
    decisionId: '1'.repeat(64),
    intentId: entryIntent.intentId,
    outcome: RiskOutcome.Approved,
    reasonCodes: [],
    decidedAt: entryAt,
    expiresAt: utcInstantFromEpochMillis(Date.parse(entryAt) + 10_000),
    policyHash,
    inputHash: '2'.repeat(64),
  })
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
    cycle,
    document,
    plan,
    entryIntent,
    entryDecision,
    entryMid,
    stopNum: Number(plan.levels.stopPriceMicros) / 1_000_000,
    targetNum: Number(plan.levels.profitLimitPriceMicros) / 1_000_000,
    makeRecon,
    makePosition,
    makeEntryOrder,
    makePortfolio,
    makeMarketData,
    makeOcoIntent,
  }
}
