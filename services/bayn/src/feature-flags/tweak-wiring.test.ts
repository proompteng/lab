import { describe, expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'

import { OrderStatus as AlpacaOrderStatus } from '../broker/alpaca/model'
import { OrderSide, OrderStatus, OrderType, TimeInForce, type Fill } from '../execution/contracts'
import { planXenonExecutableProfitLockAlpacaReplacement } from '../execution/dynamic-exit-policy'
import { regularEquitySessions } from '../market-hours'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { type XenonPlannedEnterOrder } from '../strategy/xenon-intraday-core/signals'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import {
  BAYN_FEATURE_FLAG_CATALOG,
  defaultBaynFeatureFlags,
  resolveBaynFeatureFlagsOverride,
  type BaynFeatureFlags,
} from './catalog'
import { BaynFeatureFlagsStatic, readBaynFeatureFlagsSnapshot } from './service'
import {
  JevBatchPlanVersion,
  JevCandidatePlanStatus,
  JevCandidateResultStatus,
  makeJevBatchResult,
  type JevBatchResult,
} from '../jev/batch'
import { decideJevEntry, JevEntryTargetSchema } from '../jev/decision'
import { makeJevEvaluationReceipt, JevOutcome } from '../jev/evidence'
import {
  planXenonExecutableProfitLockStopReplacement,
  type ExecutableProfitLockInput,
} from '../jev/executable-profit-lock'
import {
  decideJevExit,
  jevEffectiveMaximumHoldSchedule,
  jevMaximumHoldSchedule,
  jevProtectiveStopCrossed,
  JevExitReason,
  JevExitTargetSchema,
  xenonExitCheckpoint,
  xenonMatureGivebackCrossed,
} from '../jev/exit'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from '../jev/native.test-support'
import { makeJevObservation, ownJevObservation } from '../jev/observation'
import { decodeJevPortfolio, JevPurpose, type JevManagedPortfolio } from '../jev/portfolio'
import { portfolioRiskClusterForSymbol } from '../jev/portfolio-risk-allocator'
import {
  candidateJevProtocolV59Document,
  candidateJevProtocolV59Identity,
  v59EquityPolicyHash,
} from '../jev/protocol'
import { JevResolutionStatus, makeJevResolution } from '../jev/resolution'
import { compileJevEntry, JevAwaitingEvidence, jevBreadthRegimeQuery } from '../jev/runtime'
import { prepareJevTradingSignalBatch, xenonV59RequestFromObservation } from '../jev/trading-signals'
import { v59ContextV2PolicyHash } from '../jev/v59-context-v2'
import { makeRollingObservation } from '../jev/v59-context-v2.test-support'
import { buildV59XenonJevRequestFromEntryInput } from '../jev/v59-xenon-candidate-request'
import { makeV59Response, v59SessionFixture } from '../jev/v59-xenon-cutover.test-support'
import {
  evaluateV59XenonJevFilter,
  v59XenonJevCompletePolicyHash,
  v59XenonJevPolicyHash,
  type V59XenonJevRequest,
} from '../jev/v59-xenon-jev-questions'
import { fundXenonEntry } from '../jev/xenon-orders'
import { evaluateXenonPlanWithFullBasket, xenonEntryOrdersWithFeatures } from '../jev/xenon-signals'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { jevPositionExitPolicy } from '../jev/exit-policy'
import { JevFundedExitPlanSchema } from '../jev/strategy-exit-plan'

const plentyOfShares = () => 1_000_000n

const makeV59DecisionEvidence = async (
  minute: number,
  options?: {
    readonly featureFlags?: BaynFeatureFlags
    readonly filledSymbol?: string
    readonly filledSide?: 'LONG' | 'SHORT'
    readonly responseOverrides?: (symbol: string) => Parameters<typeof makeV59Response>[1]
  },
) => {
  const { calendar, sessionDate } = streamingFixtureRequest()
  const open = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!.openAt
  const openMs = Date.parse(open)
  const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = basePortfolio.brokerState.account.accountId
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, candidateJevProtocolV59Document)
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    query,
    perSymbol(() => 0.002),
    100,
    perSymbol(() => 1_000),
  )
  const origin = minute >= 45 ? minute - (minute % 15) : 1
  const { snapshot } = streamingFixtureFromRaw(
    {
      ...raw,
      bars: raw.bars.map((bar) => {
        const m = (Date.parse(bar.eventAt) - openMs) / 60_000
        if (minute >= 45) {
          const isStart = m === origin - 30
          const close = isStart ? 100 : m === origin ? 100.25 : 100.12
          return { ...bar, open: 100.05, high: Math.max(close, 100.1) + 0.05, low: 99.95, close, vwap: close }
        }
        return { ...bar, close: 100.2 }
      }),
    },
    query,
  )
  const fx = v59SessionFixture(query.candidateSymbols, accountId, observedAt, openMs, true, true)
  let portfolio = basePortfolio
  if (options?.filledSymbol !== undefined) {
    const qty = options.filledSide === 'SHORT' ? '-100000000000' : '100000000000'
    const costBasis = options.filledSide === 'SHORT' ? '-10000000000' : '10000000000'
    const baseState = basePortfolio.brokerState
    const positions = [
      {
        schemaVersion: 'bayn.position.v2' as const,
        accountId,
        symbol: options.filledSymbol,
        quantityAtoms: qty,
        averageEntryPriceMicros: '100000000',
        costBasisMicros: costBasis,
        marketPriceMicros: '100200000',
        marketValueMicros: options.filledSide === 'SHORT' ? '-10020000000' : '10020000000',
        unrealizedPnlMicros: options.filledSide === 'SHORT' ? '-20000000' : '20000000',
        observedAt: baseState.positionsObservedAt,
      },
    ]
    const nextStateBase = { ...baseState, positions }
    const expectedHash = Result.getOrThrow(reconciledStateHash(nextStateBase))
    portfolio = Result.getOrThrow(
      decodeJevPortfolio({
        purpose: JevPurpose.Entry,
        concurrentDisjointPositions: true as const,
        brokerState: {
          ...nextStateBase,
          reconciliation: {
            ...baseState.reconciliation,
            expectedHash,
            observedHash: expectedHash,
          },
        },
      }),
    )
  }
  const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
  const obs = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      protocol,
      snapshot,
      xenonHistory: fx.xenonHistory,
      equityShortEligibility: fx.equityShortEligibility,
      ...(options?.filledSymbol === undefined ? {} : { xenonFilledSymbols: [options.filledSymbol] }),
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(obs.payload))
  const expiresAt = new Date(Date.parse(observedAt) + protocol.inferenceValidityMs).toISOString()
  const batch = Result.getOrThrow(
    prepareJevTradingSignalBatch(
      owned,
      expiresAt,
      JevBatchPlanVersion.V8,
      options?.featureFlags === undefined ? undefined : { featureFlags: options.featureFlags },
    ),
  )
  const completedAt = new Date(Date.parse(observedAt) + 500).toISOString()
  const candidates: JevBatchResult['candidates'][number][] = []
  for (const candidate of batch.plan.candidates) {
    if (candidate.status === JevCandidatePlanStatus.Excluded) {
      candidates.push({ symbol: candidate.symbol, status: JevCandidateResultStatus.Excluded })
      continue
    }
    const built = Result.getOrThrow(
      buildV59XenonJevRequestFromEntryInput(
        candidate.request.request,
        options?.featureFlags === undefined ? undefined : { featureFlags: options.featureFlags },
      ),
    )
    const response = makeV59Response(
      built.jevRequest as V59XenonJevRequest,
      options?.responseOverrides?.(candidate.symbol),
    )
    const handoffMaterial = {
      schemaVersion: 'bayn.entry-handoff.v6' as const,
      requestId: candidate.request.requestId,
      inputHash: candidate.request.requestHash,
      visualRequestHash: built.chartHash,
      recordedAt: observedAt,
      disposition: {
        status: 'READY' as const,
        jevRequest: built.jevRequest,
        jevRequestHash: built.jevRequestHash,
      },
    }
    const { canonicalHashV1Result } = await import('../hash')
    const handoffHash = Result.getOrThrow(canonicalHashV1Result(handoffMaterial))
    const responseHash = Result.getOrThrow(canonicalHashV1Result(response))
    const receipt = Result.getOrThrow(
      makeJevEvaluationReceipt(candidate.request, {
        schemaVersion: 'bayn.jev-evaluation-receipt.v3',
        requestId: candidate.request.requestId,
        startedAt: observedAt,
        completedAt,
        outcome: {
          status: JevOutcome.Completed,
          completion: {
            handoff: { ...handoffMaterial, handoffHash },
            completedAt,
            jev: {
              status: 'RECEIVED',
              inference: {
                requestHash: built.jevRequestHash,
                responseHash,
                startedAt: observedAt,
                completedAt,
                response,
              },
            },
          },
        },
      }),
    )
    const resolution = Result.getOrThrow(
      makeJevResolution(candidate.request, receipt, {
        schemaVersion: 'bayn.jev-evaluation-resolution.v1',
        requestId: candidate.request.requestId,
        status: JevResolutionStatus.Recorded,
        receiptHash: receipt.receiptHash,
      }),
    )
    candidates.push({
      symbol: candidate.symbol,
      status: JevCandidateResultStatus.Resolved,
      requestId: candidate.request.requestId,
      receipt,
      resolution,
    })
  }
  const batchResult = Result.getOrThrow(
    makeJevBatchResult(batch.plan, {
      schemaVersion: 'bayn.jev-batch-result.v1',
      batchId: batch.plan.batchId,
      completedAt,
      candidates,
    }),
  )
  const decidedAt = new Date(Date.parse(completedAt) + 50).toISOString()
  return {
    snapshot,
    observation: owned.verified,
    protocol,
    evidence: {
      observation: obs.payload,
      batchPlan: JSON.parse(JSON.stringify(batch.plan)) as typeof batch.plan,
      batchResult,
      decidedAt,
    },
  }
}

const makeManagedXenonPortfolioFixture = (options: {
  readonly symbol: string
  readonly tag: 'F1_DIR_SEMI' | 'P2_MID_SEMI'
  readonly holdMinutes: number
  readonly entryPriceMicros: bigint
  readonly stopPriceMicros: bigint
  readonly stopLimitPriceMicros: bigint
  readonly profitLimitPriceMicros: bigint
  readonly entryMinuteFromOpen: number
  readonly elapsedMinutes: number
}) => {
  const { calendar, sessionDate } = streamingFixtureRequest()
  const session = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!
  const openMs = Date.parse(session.openAt)
  const entryAt = new Date(openMs + options.entryMinuteFromOpen * 60_000 + 5_000).toISOString()
  const observedAt = new Date(Date.parse(entryAt) + options.elapsedMinutes * 60_000).toISOString()
  const { protocol } = nativeJevMarketInputs(JevPurpose.Manage, observedAt, candidateJevProtocolV59Document)
  const baseEntryPortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = baseEntryPortfolio.brokerState.account.accountId
  const entryIntentId = '1'.repeat(64)
  const protectionIntentId = '2'.repeat(64)
  const entryDecisionHash = '3'.repeat(64)
  const qtyAtoms = '100000000000'
  const costBasisMicros = ((options.entryPriceMicros * 100n)).toString()
  const entryOrder = {
    schemaVersion: 'bayn.order.v3' as const,
    accountId,
    brokerOrderId: 'entry-order-1',
    clientOrderId: 'entry-client-1',
    intentId: entryIntentId,
    symbol: options.symbol,
    side: OrderSide.Buy,
    orderType: OrderType.Limit,
    timeInForce: TimeInForce.Day,
    quantityAtoms: qtyAtoms,
    filledQuantityAtoms: qtyAtoms,
    limitPriceMicros: options.entryPriceMicros.toString(),
    status: OrderStatus.Filled,
    observedAt,
  }
  const stopOrder = {
    schemaVersion: 'bayn.order.v3' as const,
    accountId,
    brokerOrderId: 'stop-order-1',
    clientOrderId: 'stop-client-1',
    intentId: protectionIntentId,
    symbol: options.symbol,
    side: OrderSide.Sell,
    orderType: OrderType.StopLimit,
    timeInForce: TimeInForce.Day,
    quantityAtoms: qtyAtoms,
    filledQuantityAtoms: '0',
    stopPriceMicros: options.stopPriceMicros.toString(),
    limitPriceMicros: options.stopLimitPriceMicros.toString(),
    status: OrderStatus.New,
    observedAt,
  }
  const position = {
    schemaVersion: 'bayn.position.v2' as const,
    accountId,
    symbol: options.symbol,
    quantityAtoms: qtyAtoms,
    averageEntryPriceMicros: options.entryPriceMicros.toString(),
    costBasisMicros,
    marketPriceMicros: options.entryPriceMicros.toString(),
    marketValueMicros: costBasisMicros,
    unrealizedPnlMicros: '0',
    observedAt,
  }
  const baseState = {
    ...baseEntryPortfolio.brokerState,
    positions: [position],
    positionsObservedAt: observedAt,
    orders: [entryOrder, stopOrder],
    ordersObservedAt: observedAt,
    account: { ...baseEntryPortfolio.brokerState.account, observedAt },
    reconciliation: {
      ...baseEntryPortfolio.brokerState.reconciliation,
      reconciledAt: observedAt,
    },
  }
  const expectedHash = Result.getOrThrow(reconciledStateHash(baseState))
  const plan = Schema.decodeUnknownSync(JevFundedExitPlanSchema)({
    schemaVersion: 'bayn.jev-funded-exit-plan.v4',
    levels: {
      schemaVersion: 'bayn.jev-strategy-exit-plan.v4',
      proposalId: '4'.repeat(64),
      symbol: options.symbol,
      source: { setup: 'XENON_V2D', tag: options.tag, targetBasis: 'PROTECTIVE_BRACKET' },
      sourceStartAt: session.openAt,
      sourceEndAt: new Date(openMs + options.entryMinuteFromOpen * 60_000).toISOString(),
      maximumHoldingMinutes: options.holdMinutes,
      maximumEntryPriceMicros: options.entryPriceMicros.toString(),
      stopPriceMicros: options.stopPriceMicros.toString(),
      stopLimitPriceMicros: options.stopLimitPriceMicros.toString(),
      profitLimitPriceMicros: options.profitLimitPriceMicros.toString(),
      rule: 'source-anchored-complete-plan',
    },
    maximumQuantityAtoms: qtyAtoms,
    acquisitionCostMicros: costBasisMicros,
    estimatedStopNetMicros: ((options.stopLimitPriceMicros * 100n)).toString(),
    estimatedTargetNetMicros: ((options.profitLimitPriceMicros * 100n)).toString(),
  })
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      purpose: JevPurpose.Manage,
      brokerState: {
        ...baseState,
        reconciliation: {
          ...baseState.reconciliation,
          expectedHash,
          observedHash: expectedHash,
        },
      },
      entryDecisionHash,
      exitPolicy: jevPositionExitPolicy(protocol, { [options.symbol]: plan }),
      protectionIntentIds: [protectionIntentId],
      exitRequestedAt: null,
      profitExitRequested: false,
      entryIntentIds: [entryIntentId],
      entryFills: [
        {
          schemaVersion: 'bayn.fill.v2',
          accountId,
          fillId: 'fill-1',
          brokerOrderId: 'entry-order-1',
          clientOrderId: 'entry-client-1',
          intentId: entryIntentId,
          symbol: options.symbol,
          side: OrderSide.Buy,
          quantityAtoms: qtyAtoms,
          priceAtoms: (options.entryPriceMicros * 1_000n).toString(),
          feeMicros: '0',
          occurredAt: entryAt,
        },
      ],
      entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
      protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
    }),
  ) as JevManagedPortfolio
  return { calendar, sessionDate, session, openMs, entryAt, observedAt, protocol, plan, portfolio }
}

describe('Bayn 13 strategy feature flags wiring', () => {
  test('catalog contains exactly 13 flags all defaulting to false and baseline golden hashes remain bit-for-bit unchanged', () => {
    expect(BAYN_FEATURE_FLAG_CATALOG).toHaveLength(13)
    for (const entry of BAYN_FEATURE_FLAG_CATALOG) {
      expect(entry.defaultValue).toBe(false)
      expect(defaultBaynFeatureFlags[entry.field]).toBe(false)
    }
    expect(v59XenonJevPolicyHash).toBe('77966361055af0a1a3a24c7ae9d03dcb9d06cc3e491d2efde128e062e67cfda4')
    expect(v59XenonJevCompletePolicyHash).toBe('0f4f4ea6c1de7484551bf1b27cce2c47bd86b0cbe322b124411eef6a9b17abcd')
    expect(v59EquityPolicyHash).toBe('4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89')
    expect(candidateJevProtocolV59Identity.protocolHash).toBe(
      'f6b0f64f33020871a350e2e053285d614e4d85f695616bf78362b6578673d452',
    )
  })

  test('BaynFeatureFlagsStatic service threads flags via Effect context and defaults all-false when absent', async () => {
    const absent = await Effect.runPromise(readBaynFeatureFlagsSnapshot)
    expect(absent).toEqual(defaultBaynFeatureFlags)

    const overridden = await Effect.runPromise(
      readBaynFeatureFlagsSnapshot.pipe(Effect.provide(BaynFeatureFlagsStatic({ xenonRetireRollingEntries: true }))),
    )
    expect(overridden.xenonRetireRollingEntries).toBe(true)
    expect(overridden.xenonStrongRollingGate).toBe(false)
  })

  test('Flag 1 (xenonTightQuoteUnclampedEntry): unclamps tight-quote entry limit when enabled while all-false stays clamped', () => {
    const { observation } = makeRollingObservation({ minute: 1 })
    const contexts = Result.getOrThrow(xenonEntryOrdersWithFeatures(observation, { graceMinutes: 2 }))
    const longCtx = contexts.find((ctx) => ctx.order.side === 'LONG')!
    const symbol = longCtx.order.symbol
    const quote = observation.snapshot.latestQuotes[symbol]!
    const tightObservation = {
      ...observation,
      snapshot: {
        ...observation.snapshot,
        latestQuotes: {
          ...observation.snapshot.latestQuotes,
          [symbol]: { ...quote, bidPrice: 100.18, askPrice: 100.2, bidSize: 200, askSize: 200 },
        },
        trades: observation.snapshot.trades.map((trade) =>
          trade.symbol === symbol ? { ...trade, price: 100.19 } : trade,
        ),
      },
    }
    const baseOpts = {
      executionParityMode: 'v59_bundle_l1_l2t10_l3_g2' as const,
      minute: longCtx.signalMinute,
      originatingMinute: longCtx.originatingMinute,
      originatingBarCloseMicros: longCtx.originatingBarCloseMicros,
    }
    const baseline = Result.getOrThrow(fundXenonEntry(tightObservation, longCtx.order, plentyOfShares, baseOpts))!
    const flagFalse = Result.getOrThrow(
      fundXenonEntry(tightObservation, longCtx.order, plentyOfShares, {
        ...baseOpts,
        featureFlags: defaultBaynFeatureFlags,
      }),
    )!
    const flagTrue = Result.getOrThrow(
      fundXenonEntry(tightObservation, longCtx.order, plentyOfShares, {
        ...baseOpts,
        featureFlags: resolveBaynFeatureFlagsOverride({ xenonTightQuoteUnclampedEntry: true }),
      }),
    )!
    expect(flagFalse).toEqual(baseline)
    expect(baseline.tradeAnchoredEntryDecision?.clampedToDisplayedQuote).toBe(true)
    expect(flagTrue.tradeAnchoredEntryDecision?.clampedToDisplayedQuote).toBe(false)
    expect(BigInt('maximumEntryPriceMicros' in flagTrue.exitPlan.levels ? flagTrue.exitPlan.levels.maximumEntryPriceMicros : '0')).toBeGreaterThan(
      BigInt('maximumEntryPriceMicros' in baseline.exitPlan.levels ? baseline.exitPlan.levels.maximumEntryPriceMicros : '0'),
    )
  })

  test('Flag 2 (xenonP2SingleLegPerWindow): blocks stacking a second P2_MID leg after first fill when enabled', async () => {
    const flat = await makeV59DecisionEvidence(45)
    const flatTarget = Result.getOrThrow(decideJevEntry(flat.evidence))
    expect(flatTarget.featureFlags).toBeUndefined()
    const firstSym = flatTarget.selectedSymbols[0]!

    const stacked = await makeV59DecisionEvidence(46, { filledSymbol: firstSym, filledSide: 'LONG' })
    const baseline = Result.getOrThrow(decideJevEntry(stacked.evidence))
    const flagTrue = Result.getOrThrow(
      decideJevEntry(stacked.evidence, {
        featureFlags: resolveBaynFeatureFlagsOverride({ xenonP2SingleLegPerWindow: true }),
      }),
    )
    expect(baseline.selectedSymbols).toHaveLength(1)
    expect(baseline.selectedSymbols[0]).not.toBe(firstSym)
    expect(flagTrue.selectedSymbols).toEqual([])
    expect(Schema.is(JevEntryTargetSchema)(flagTrue)).toBe(true)
  })

  test('Flag 3 (xenonStrongRollingGate) & Flag 4 (xenonRetireRollingEntries): gate rolling P2 windows with retire taking fail-closed precedence over strong', () => {
    // Late rolling window minute 255 (> maxSignalMinute 240): baseline admits, strong gate rejects.
    const late = makeRollingObservation({ minute: 255 })
    const lateBaseline = Result.getOrThrow(evaluateXenonPlanWithFullBasket(late.observation, { graceMinutes: 2 }))
    const lateStrong = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(late.observation, {
        graceMinutes: 2,
        featureFlags: resolveBaynFeatureFlagsOverride({ xenonStrongRollingGate: true }),
      }),
    )
    expect(lateBaseline.orders.length).toBeGreaterThan(0)
    expect(lateStrong.orders).toEqual([])

    // Strong early rolling window minute 90 (<= 240): baseline admits, strong gate admits when completedP2Baskets=0
    // and rejects when completedP2Baskets=1; retire gate rejects even at completedP2Baskets=0 AND overrides strong!
    const early = makeRollingObservation({ minute: 90, atr10RangeBpsBySymbol: { QQQ: 80 } })
    const earlyBaseline = Result.getOrThrow(evaluateXenonPlanWithFullBasket(early.observation, { graceMinutes: 2 }))
    expect(earlyBaseline.orders.length).toBeGreaterThan(0)

    const earlyStrongCapped = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(early.observation, {
        graceMinutes: 2,
        completedP2Baskets: 1,
        featureFlags: resolveBaynFeatureFlagsOverride({ xenonStrongRollingGate: true }),
      }),
    )
    expect(earlyStrongCapped.orders).toEqual([])

    const earlyRetired = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(early.observation, {
        graceMinutes: 2,
        completedP2Baskets: 0,
        featureFlags: resolveBaynFeatureFlagsOverride({ xenonRetireRollingEntries: true }),
      }),
    )
    expect(earlyRetired.orders).toEqual([])

    const retireOverridesStrong = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(early.observation, {
        graceMinutes: 2,
        completedP2Baskets: 0,
        featureFlags: resolveBaynFeatureFlagsOverride({
          xenonStrongRollingGate: true,
          xenonRetireRollingEntries: true,
        }),
      }),
    )
    expect(retireOverridesStrong.orders).toEqual([])

    // Opening F1/F3 minute 1 is unaffected by retireRollingEntries!
    const open = makeRollingObservation({ minute: 1 })
    const openBaseline = Result.getOrThrow(evaluateXenonPlanWithFullBasket(open.observation, { graceMinutes: 2 }))
    const openRetired = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(open.observation, {
        graceMinutes: 2,
        featureFlags: resolveBaynFeatureFlagsOverride({ xenonRetireRollingEntries: true }),
      }),
    )
    expect(openRetired.orders).toEqual(openBaseline.orders)
  })

  test('Flag 5 (xenonRollingFirstIntentPerCluster): blocks duplicate same-cluster rolling intents in batch and after prior rolling cluster order', () => {
    const rolling = makeRollingObservation({ minute: 90 })
    const baseline = Result.getOrThrow(evaluateXenonPlanWithFullBasket(rolling.observation, { graceMinutes: 2 }))
    expect(baseline.orders.length).toBeGreaterThan(1)
    const firstCluster = portfolioRiskClusterForSymbol(baseline.orders[0]!.symbol)!

    // Within-batch deduplication: at most one rolling order per cluster
    const deduped = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(rolling.observation, {
        graceMinutes: 2,
        featureFlags: resolveBaynFeatureFlagsOverride({ xenonRollingFirstIntentPerCluster: true }),
      }),
    )
    const keptClusters = deduped.orders
      .filter((o) => o.action === 'ENTER' && o.tag.startsWith('P2_MID'))
      .map((o) => portfolioRiskClusterForSymbol(o.symbol))
    expect(new Set(keptClusters).size).toBe(keptClusters.length)

    // Prior rolling cluster occupied: every symbol in firstCluster is blocked
    const priorBlocked = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(rolling.observation, {
        graceMinutes: 2,
        priorRollingClusters: [firstCluster],
        featureFlags: resolveBaynFeatureFlagsOverride({ xenonRollingFirstIntentPerCluster: true }),
      }),
    )
    expect(
      priorBlocked.orders.some(
        (o) => o.action === 'ENTER' && portfolioRiskClusterForSymbol(o.symbol) === firstCluster,
      ),
    ).toBe(false)
  })

  test('Flag 6 (xenonRollingConvictionMode): switches P2_MID legs from VETO_ONLY to CONVICTION and rejects weak conviction', () => {
    const rolling = makeRollingObservation({ minute: 90 })
    const ctx = Result.getOrThrow(xenonEntryOrdersWithFeatures(rolling.observation, { graceMinutes: 2 }))[0]!
    const entryInput = Result.getOrThrow(xenonV59RequestFromObservation(rolling.observation, ctx))
    const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(entryInput.input))
    const weakConvictionResponse = makeV59Response(built.jevRequest as V59XenonJevRequest, {
      catalyst: 0.4,
      excursion: 0.45,
      scoreProbs: { '0': 0.1, '1': 0.25, '2': 0.45, '3': 0.15, '4': 0.05 },
    })

    const vetoOnlyDecision = evaluateV59XenonJevFilter({
      admission: 'VETO_ONLY',
      request: built.jevRequest as V59XenonJevRequest,
      rawResponse: weakConvictionResponse,
      symbol: ctx.order.symbol,
      tag: ctx.order.tag,
      side: ctx.order.side,
      featureFlags: defaultBaynFeatureFlags,
    })
    const convictionDecision = evaluateV59XenonJevFilter({
      admission: 'VETO_ONLY',
      request: built.jevRequest as V59XenonJevRequest,
      rawResponse: weakConvictionResponse,
      symbol: ctx.order.symbol,
      tag: ctx.order.tag,
      side: ctx.order.side,
      featureFlags: resolveBaynFeatureFlagsOverride({ xenonRollingConvictionMode: true }),
    })
    expect(vetoOnlyDecision.admitted).toBe(true)
    expect(convictionDecision.admitted).toBe(false)
    expect(convictionDecision.rejectionReason).not.toBeNull()
  })

  test('Flag 7 (jevEntryEvidenceDriftGuard): fails closed with JevAwaitingEvidence on P2_MID post-observation reversal', async () => {
    const { snapshot, evidence } = await makeV59DecisionEvidence(180)
    const target = Result.getOrThrow(decideJevEntry(evidence))
    const sym = target.selectedSymbols[0]!
    const baseQuote = snapshot.latestQuotes[sym]!
    const obsSnapshot = {
      ...snapshot,
      latestQuotes: {
        ...snapshot.latestQuotes,
        [sym]: { ...baseQuote, bidPrice: 100.19, askPrice: 100.21 },
      },
    }
    const reversedPricing = {
      ...snapshot,
      latestQuotes: {
        ...snapshot.latestQuotes,
        [sym]: { ...baseQuote, bidPrice: 100.045, askPrice: 100.13 },
      },
      trades: snapshot.trades.map((trade) => (trade.symbol === sym ? { ...trade, price: 100.0875 } : trade)),
    }
    expect(Result.isSuccess(compileJevEntry(target, obsSnapshot, reversedPricing))).toBe(true)
    const guarded = compileJevEntry(target, obsSnapshot, reversedPricing, {
      featureFlags: resolveBaynFeatureFlagsOverride({ jevEntryEvidenceDriftGuard: true }),
    })
    expect(Result.isFailure(guarded)).toBe(true)
    if (Result.isFailure(guarded)) {
      expect(guarded.failure).toBeInstanceOf(JevAwaitingEvidence)
      if (guarded.failure instanceof JevAwaitingEvidence) {
        expect(guarded.failure.message).toContain('POST_OBSERVATION_REVERSAL')
      }
    }
  })

  test('Flag 8 (xenonSessionReentryGate): blocks non-qualifying same-day re-entry after a prior loss while admitting same-side post-win re-entry', () => {
    const rolling = makeRollingObservation({ minute: 90 })
    const baseline = Result.getOrThrow(evaluateXenonPlanWithFullBasket(rolling.observation, { graceMinutes: 2 }))
    const firstOrder = baseline.orders.find((o): o is XenonPlannedEnterOrder => o.action === 'ENTER')!
    const priorCloseAt = new Date(Date.parse(rolling.observation.snapshot.manifest.rangeEndAt) - 10 * 60_000).toISOString()

    // Prior losing round trip on firstOrder.symbol
    const losingFills: readonly Fill[] = [
      {
        schemaVersion: 'bayn.fill.v2',
        accountId: rolling.observation.portfolio.brokerState.account.accountId,
        fillId: 'loss-open',
        brokerOrderId: 'ord-open',
        clientOrderId: 'cid-open',
        symbol: firstOrder.symbol,
        side: OrderSide.Buy,
        quantityAtoms: '10000000000',
        priceAtoms: '100000000000',
        feeMicros: '0',
        occurredAt: new Date(Date.parse(priorCloseAt) - 5 * 60_000).toISOString(),
      },
      {
        schemaVersion: 'bayn.fill.v2',
        accountId: rolling.observation.portfolio.brokerState.account.accountId,
        fillId: 'loss-close',
        brokerOrderId: 'ord-close',
        clientOrderId: 'cid-close',
        symbol: firstOrder.symbol,
        side: OrderSide.Sell,
        quantityAtoms: '10000000000',
        priceAtoms: '99000000000',
        feeMicros: '0',
        occurredAt: priorCloseAt,
      },
    ]

    const flagOff = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(rolling.observation, {
        graceMinutes: 2,
        sessionFills: losingFills,
        featureFlags: defaultBaynFeatureFlags,
      }),
    )
    expect(flagOff.orders.some((o) => o.symbol === firstOrder.symbol)).toBe(true)

    const flagOnLoss = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(rolling.observation, {
        graceMinutes: 2,
        sessionFills: losingFills,
        featureFlags: resolveBaynFeatureFlagsOverride({ xenonSessionReentryGate: true }),
      }),
    )
    expect(flagOnLoss.orders.some((o) => o.symbol === firstOrder.symbol)).toBe(false)

    // Same-side re-entry after a net-positive round trip IS admitted!
    const flagOnWin = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(rolling.observation, {
        graceMinutes: 2,
        sessionClosedRoundTrips: [
          {
            symbol: firstOrder.symbol,
            side: firstOrder.side,
            netPnlMicros: '25000000',
            closedAt: priorCloseAt,
          },
        ],
        featureFlags: resolveBaynFeatureFlagsOverride({ xenonSessionReentryGate: true }),
      }),
    )
    expect(flagOnWin.orders.some((o) => o.symbol === firstOrder.symbol)).toBe(true)
  })

  test('Flag 9 (xenonWinnerHoldExtension): extends profitable directional Xenon hold to flatten while keeping losers at nominal max-hold and preserving protective stops', () => {
    const fx = makeManagedXenonPortfolioFixture({
      symbol: 'NVDA',
      tag: 'P2_MID_SEMI',
      holdMinutes: 149,
      entryPriceMicros: 100_000_000n,
      stopPriceMicros: 98_500_000n,
      stopLimitPriceMicros: 98_300_000n,
      profitLimitPriceMicros: 112_000_000n,
      entryMinuteFromOpen: 180,
      elapsedMinutes: 149,
    })
    const baseSchedule = jevMaximumHoldSchedule(fx.entryAt, fx.plan, fx.protocol)
    const flagOff = jevEffectiveMaximumHoldSchedule(fx.entryAt, fx.plan, fx.protocol, {
      featureFlags: defaultBaynFeatureFlags,
      winnerHoldContext: {
        calendar: fx.calendar,
        sessionDate: fx.sessionDate,
        observedAt: fx.observedAt,
        entryPriceMicros: 100_000_000n,
        completedBarCloseMicros: 101_000_000n,
      },
    })
    expect(flagOff.extendedToFlatten).toBe(false)
    expect(flagOff.maximumHoldDueAt).toBe(baseSchedule.maximumHoldDueAt)

    const flagOnWinner = jevEffectiveMaximumHoldSchedule(fx.entryAt, fx.plan, fx.protocol, {
      featureFlags: resolveBaynFeatureFlagsOverride({ xenonWinnerHoldExtension: true }),
      winnerHoldContext: {
        calendar: fx.calendar,
        sessionDate: fx.sessionDate,
        observedAt: fx.observedAt,
        entryPriceMicros: 100_000_000n,
        completedBarCloseMicros: 101_000_000n,
      },
    })
    expect(flagOnWinner.extendedToFlatten).toBe(true)
    expect(Date.parse(flagOnWinner.maximumHoldDueAt)).toBeGreaterThan(Date.parse(baseSchedule.maximumHoldDueAt))

    // Non-profitable position is NOT extended even with flag enabled
    const flagOnLoser = jevEffectiveMaximumHoldSchedule(fx.entryAt, fx.plan, fx.protocol, {
      featureFlags: resolveBaynFeatureFlagsOverride({ xenonWinnerHoldExtension: true }),
      winnerHoldContext: {
        calendar: fx.calendar,
        sessionDate: fx.sessionDate,
        observedAt: fx.observedAt,
        entryPriceMicros: 100_000_000n,
        completedBarCloseMicros: 99_800_000n,
      },
    })
    expect(flagOnLoser.extendedToFlatten).toBe(false)
    expect(flagOnLoser.maximumHoldDueAt).toBe(baseSchedule.maximumHoldDueAt)

    // P2_EXIT checkpoint is suppressed for profitable winner when flag enabled
    const p2ExitAt = new Date(fx.openMs + 365 * 60_000 + 5_000).toISOString()
    expect(xenonExitCheckpoint(fx.protocol, fx.plan, fx.calendar, fx.sessionDate, p2ExitAt, fx.portfolio)).toBe(
      JevExitReason.XenonPhaseClose,
    )
    expect(
      xenonExitCheckpoint(fx.protocol, fx.plan, fx.calendar, fx.sessionDate, p2ExitAt, fx.portfolio, {
        featureFlags: resolveBaynFeatureFlagsOverride({ xenonWinnerHoldExtension: true }),
        entryPriceMicros: 100_000_000n,
        completedBarCloseMicros: 101_000_000n,
      }),
    ).toBeUndefined()

    // Protective stop remains strictly enforced
    expect(jevProtectiveStopCrossed(98_500_000n, fx.plan.levels, fx.portfolio)).toBe(true)
  })

  test('Flag 10 (xenonMatureGivebackExit): triggers JevExitReason.XenonMatureGiveback on mature >=50bp peak with >=50% giveback and reproduces via JevExitTargetSchema', () => {
    const fx = makeManagedXenonPortfolioFixture({
      symbol: 'NVDA',
      tag: 'F1_DIR_SEMI',
      holdMinutes: 119,
      entryPriceMicros: 100_000_000n,
      stopPriceMicros: 98_500_000n,
      stopLimitPriceMicros: 98_300_000n,
      profitLimitPriceMicros: 112_000_000n,
      entryMinuteFromOpen: 2,
      elapsedMinutes: 80,
    })
    const draft = nativeJevCycleDraft(fx.protocol, fx.calendar, fx.portfolio.brokerState.account.accountId, 'a'.repeat(64))
    const firstFullBarMs = Math.ceil(Date.parse(fx.entryAt) / 60_000) * 60_000
    const minuteEndMs = Math.floor(Date.parse(fx.observedAt) / 60_000) * 60_000
    const breadthQuery = {
      ...Result.getOrThrow(jevBreadthRegimeQuery(draft, fx.protocol, fx.calendar, fx.observedAt)),
      archiveWatermarks: [] as const,
    }
    const perSymbol = <T>(get: (symbol: string) => T) =>
      Object.fromEntries((breadthQuery.symbols ?? []).map((symbol) => [symbol, get(symbol)]))
    const raw = makeIntradayMomentumTestSnapshot(
      fx.protocol,
      breadthQuery,
      perSymbol(() => 0.001),
      100,
      perSymbol(() => 1_000),
    )
    const peakBarMs = firstFullBarMs + 30 * 60_000
    const latestBarMs = minuteEndMs - 60_000
    const { snapshot } = streamingFixtureFromRaw(
      {
        ...raw,
        bars: raw.bars.map((bar) => {
          const ms = Date.parse(bar.eventAt)
          if (bar.symbol !== 'NVDA') return bar
          if (ms === peakBarMs) return { ...bar, open: 100.8, high: 101.2, low: 100.7, close: 101.0, vwap: 101.0 } // +100bp peak
          if (ms === latestBarMs) return { ...bar, open: 100.6, high: 100.65, low: 100.35, close: 100.4, vwap: 100.4 } // +40bp (60% giveback)
          return { ...bar, open: 100.5, high: 100.55, low: 100.45, close: 100.5, vwap: 100.5 }
        }),
      },
      breadthQuery,
    )

    expect(
      Result.getOrThrow(
        xenonMatureGivebackCrossed({
          protocol: fx.protocol,
          plan: fx.plan,
          portfolio: fx.portfolio,
          snapshot,
          observedAt: fx.observedAt,
          featureFlags: defaultBaynFeatureFlags,
        }),
      ),
    ).toBe(false)

    const givebackFlags = resolveBaynFeatureFlagsOverride({ xenonMatureGivebackExit: true })
    expect(
      Result.getOrThrow(
        xenonMatureGivebackCrossed({
          protocol: fx.protocol,
          plan: fx.plan,
          portfolio: fx.portfolio,
          snapshot,
          observedAt: fx.observedAt,
          featureFlags: givebackFlags,
        }),
      ),
    ).toBe(true)

    const exitEvidence = {
      cycleId: 'a'.repeat(64),
      sessionDate: fx.sessionDate,
      protocol: fx.protocol,
      portfolio: fx.portfolio,
      observedAt: fx.observedAt,
      trigger: {
        reason: JevExitReason.XenonMatureGiveback,
        manifest: snapshot.manifest,
        rows: Result.getOrThrow(persistIntradayRecordRows(snapshot)),
      },
    }
    expect(Result.isFailure(decideJevExit(exitEvidence, { featureFlags: defaultBaynFeatureFlags }))).toBe(true)
    const exitTarget = Result.getOrThrow(decideJevExit(exitEvidence, { featureFlags: givebackFlags }))
    expect(exitTarget.reason).toBe(JevExitReason.XenonMatureGiveback)
    expect(Schema.is(JevExitTargetSchema)(exitTarget)).toBe(true)
  })

  test('Flag 11 (xenonExecutableProfitLock): computes monotonic stop-limit PATCH replacement locking 50% of sustained tight peak without ever loosening stop', () => {
    const entryCompletedAt = '2026-03-10T14:30:00.000Z'
    const firstExitAt = '2026-03-10T16:15:00.000Z'
    // Hold >= 75m (at 15:46:00Z..15:46:20Z = 76m), sustained tight quote (+100bp peak = 101.00, 1bp spread)
    const quoteTrace: ExecutableProfitLockInput = {
      symbol: 'NVDA',
      side: 'LONG',
      entryNotionalMicros: 10_000_000_000n,
      quantityAtoms: 100_000_000_000n,
      entryCompletedAt,
      firstExitAt,
      actualGrossMicros: 0n,
      initialStopPriceMicros: 98_500_000n,
      quotes: [
        {
          tickAt: '2026-03-10T15:46:00.000Z',
          eventAt: '2026-03-10T15:46:00.000Z',
          ingestedAt: '2026-03-10T15:46:00.000Z',
          priceMicros: '101000000',
          oppositePriceMicros: '101010000',
          displayedShares: 500,
        },
        {
          tickAt: '2026-03-10T15:46:08.000Z',
          eventAt: '2026-03-10T15:46:08.000Z',
          ingestedAt: '2026-03-10T15:46:08.000Z',
          priceMicros: '101000000',
          oppositePriceMicros: '101010000',
          displayedShares: 500,
        },
        {
          tickAt: '2026-03-10T15:46:16.000Z',
          eventAt: '2026-03-10T15:46:16.000Z',
          ingestedAt: '2026-03-10T15:46:16.000Z',
          priceMicros: '101000000',
          oppositePriceMicros: '101010000',
          displayedShares: 500,
        },
      ],
    }

    const disabled = planXenonExecutableProfitLockStopReplacement({
      featureFlags: defaultBaynFeatureFlags,
      quoteTrace,
      currentStopPriceMicros: 98_500_000n,
      currentStopLimitPriceMicros: 98_300_000n,
    })
    expect(disabled.shouldReplace).toBe(false)
    if (!disabled.shouldReplace) expect(disabled.reason).toBe('FLAG_DISABLED')

    const enabled = Result.getOrThrow(
      planXenonExecutableProfitLockAlpacaReplacement({
        featureFlags: resolveBaynFeatureFlagsOverride({ xenonExecutableProfitLock: true }),
        quoteTrace,
        protection: {
          observedAt: '2026-03-10T15:46:16.000Z',
          openQuantityAtoms: 100_000_000_000n,
          stopQuantityAtoms: 100_000_000_000n,
          stopFilledQuantityAtoms: 0n,
          stopStatus: AlpacaOrderStatus.New,
          initialStopPriceMicros: 98_500_000n,
          stopPriceMicros: 98_500_000n,
          stopLimitPriceMicros: 98_300_000n,
          takeProfit: {
            priceMicros: 112_000_000n,
            quantityAtoms: 100_000_000_000n,
            filledQuantityAtoms: 0n,
            status: AlpacaOrderStatus.New,
          },
          identity: {
            brokerOrderId: 'broker-stop-1',
            currentClientOrderId: 'client-stop-1',
            existingClientOrderIds: ['client-parent-1', 'client-tp-1'],
          },
        },
      }),
    )
    expect(enabled.shouldReplace).toBe(true)
    if (enabled.shouldReplace) {
      // Locks 50% of +100bp peak => 100.50 stop (strictly tighter than 98.50, preserves 0.20 collar -> 100.30 limit)
      expect(enabled.stopPriceMicros).toBe(100_500_000n)
      expect(enabled.stopLimitPriceMicros).toBe(100_300_000n)
      expect(enabled.request.method).toBe('PATCH')
      expect(enabled.request.body.stop_price).toBe('100.5')
      expect(enabled.request.body.limit_price).toBe('100.3')
    }

    // Never loosens an already-tighter stop (100.60 > 100.50)
    const noLoosen = planXenonExecutableProfitLockStopReplacement({
      featureFlags: resolveBaynFeatureFlagsOverride({ xenonExecutableProfitLock: true }),
      quoteTrace,
      currentStopPriceMicros: 100_600_000n,
      currentStopLimitPriceMicros: 100_400_000n,
    })
    expect(noLoosen.shouldReplace).toBe(false)
  })

  test('Flag 12 (xenonRollingCostHurdleGate): fails closed on missing/negative net edge or insufficient L1 depth and admits positive net edge with full depth', async () => {
    const { snapshot, evidence } = await makeV59DecisionEvidence(180)
    const target = Result.getOrThrow(decideJevEntry(evidence))
    const sym = target.selectedSymbols[0]!
    const costHurdleFlags = resolveBaynFeatureFlagsOverride({ xenonRollingCostHurdleGate: true })

    // Flag off: admitted without edge estimate
    expect(Result.isSuccess(compileJevEntry(target, snapshot, snapshot))).toBe(true)

    // Flag on without edge estimate: fails closed (INSUFFICIENT_EVIDENCE)
    const missingEdge = compileJevEntry(target, snapshot, snapshot, { featureFlags: costHurdleFlags })
    expect(Result.isFailure(missingEdge)).toBe(true)
    if (Result.isFailure(missingEdge)) {
      expect(missingEdge.failure).toBeInstanceOf(JevAwaitingEvidence)
      if (missingEdge.failure instanceof JevAwaitingEvidence) {
        expect(missingEdge.failure.message).toContain('INSUFFICIENT_EVIDENCE')
      }
    }

    // Flag on with negative net edge: fails closed (REJECT)
    const negEdge = compileJevEntry(target, snapshot, snapshot, {
      featureFlags: costHurdleFlags,
      rollingCostHurdleBySymbol: {
        [sym]: {
          grossEdgeBps: 5,
          uncertaintyBps: 4,
          spreadBps: 2,
          delayCostBps: 1,
          feeBps: 1,
          slippageBps: 0,
          depthCoverageRatio: 2.0,
        },
      },
    })
    expect(Result.isFailure(negEdge)).toBe(true)
    if (Result.isFailure(negEdge)) {
      expect(negEdge.failure).toBeInstanceOf(JevAwaitingEvidence)
      if (negEdge.failure instanceof JevAwaitingEvidence) {
        expect(negEdge.failure.message).toContain('REJECT')
      }
    }

    // Flag on with positive net edge but < 1.0 L1 depth coverage: fails closed (INSUFFICIENT_EVIDENCE)
    const thinDepth = compileJevEntry(target, snapshot, snapshot, {
      featureFlags: costHurdleFlags,
      rollingCostHurdleBySymbol: {
        [sym]: {
          grossEdgeBps: 20,
          uncertaintyBps: 4,
          spreadBps: 2,
          delayCostBps: 1,
          feeBps: 1,
          slippageBps: 0,
          depthCoverageRatio: 0.5,
        },
      },
    })
    expect(Result.isFailure(thinDepth)).toBe(true)

    // Flag on with positive net edge AND full L1 depth coverage (>= 1.0): admitted!
    const admitted = compileJevEntry(target, snapshot, snapshot, {
      featureFlags: costHurdleFlags,
      rollingCostHurdleBySymbol: {
        [sym]: {
          grossEdgeBps: 20,
          uncertaintyBps: 4,
          spreadBps: 2,
          delayCostBps: 1,
          feeBps: 1,
          slippageBps: 0,
          depthCoverageRatio: 1.5,
        },
      },
    })
    expect(Result.isSuccess(admitted)).toBe(true)
  })

  test('Flag 13 (xenonV59ContextChartV2): switches v59 chart and prompt rendering to v2 while all-false keeps v1 identical', () => {
    const { observation } = makeRollingObservation({ minute: 90 })
    const ctx = Result.getOrThrow(xenonEntryOrdersWithFeatures(observation, { graceMinutes: 2 }))[0]!
    const v1Input = Result.getOrThrow(xenonV59RequestFromObservation(observation, ctx))
    const v1Built = Result.getOrThrow(
      buildV59XenonJevRequestFromEntryInput(v1Input.input, { featureFlags: defaultBaynFeatureFlags }),
    )
    const v2Flags = resolveBaynFeatureFlagsOverride({ xenonV59ContextChartV2: true })
    const v2Input = Result.getOrThrow(
      xenonV59RequestFromObservation(observation, ctx, undefined, undefined, { featureFlags: v2Flags }),
    )
    const v2Built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(v2Input.input, { featureFlags: v2Flags }))

    expect(v1Built.policyHash).toBe(v59XenonJevPolicyHash)
    expect(v2Built.policyHash).toBe(v59ContextV2PolicyHash)
    expect(v2Built.chartHash).not.toBe(v1Built.chartHash)
    expect(v2Built.jevRequestHash).not.toBe(v1Built.jevRequestHash)
  })
})
