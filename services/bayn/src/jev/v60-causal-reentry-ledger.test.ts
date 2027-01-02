import { describe, expect, spyOn, test } from 'bun:test'
import { Effect, Logger, Option, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { BrokerRead } from '../broker/alpaca/model'
import { AutonomousCycleSchema, CycleState } from '../cycle/model'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { BrokerEnvironment } from '../execution/authority'
import {
  Authority,
  OrderSide,
  OrderStatus,
  OrderType,
  TimeInForce,
  type Fill,
  type Order,
} from '../execution/contracts'
import { legacyFillSchemaVersion, legacyOrderV2SchemaVersion } from '../execution/legacy-wire'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import {
  defaultBaynFeatureFlags,
  featureFlagValueFromSnapshot,
  resolveBaynFeatureFlagsOverride,
} from '../feature-flags/catalog'
import { BaynFeatureFlagsService } from '../feature-flags/service'
import { canonicalHashV1Result } from '../hash'
import { regularEquitySessions } from '../market-hours'
import { CandidateObservationStore } from '../observe-composition/candidate-observation'
import { prepareObserveDecisionReads, readObserveDecisionFacts } from '../observe-composition/decision-builder'
import {
  compileObserveStrategyDecision,
  prepareExecutionSessionBinding,
} from '../observe-composition/decision-builder/entry-observation'
import {
  accountId as harnessAccountId,
  reconciliationResultAt,
} from '../observe-composition/observe-composition-harness.test-support'
import { quantityScale } from '../quantity'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { strictParseOptions } from '../schemas'
import { makeJevStrategyRuntime } from '../strategy'
import { isShortExitPlan } from '../strategy/funded-exit-plan'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { shortEntryBrokerReads } from '../testing/entry-broker-reads.test-support'
import { provenance } from '../testing/runtime-fixtures'
import * as sessionReentryPolicy from './session-reentry-policy'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { JevBatchPlanVersion, JevCandidatePlanStatus, JevCandidateResultStatus, makeJevBatchResult } from './batch'
import { JevBatchStore } from './batch-evaluation'
import { JevClient } from './client'
import { decideJevEntry, JevEntryTargetSchema } from './decision'
import { entryInferenceFixtureLayer } from './entry-inference.test-support'
import { JevEvaluationStore } from './evaluation'
import { JevOutcome, makeJevEvaluationReceipt } from './evidence'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { decodeJevPortfolio, JevPurpose } from './portfolio'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document } from './protocol'
import { JevResolutionStatus, makeJevResolution } from './resolution'
import {
  prepareJevTradingSignalBatch,
  reproduceJevTradingSignalBatchEvidence,
  makeJevTradingSignalRequest,
  type JevTradingSignalOptions,
} from './trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import type { V59XenonJevRequest } from './v59-xenon-jev-questions'
import { originatingXenonDecisionMinute, xenonEntryOrdersWithFeatures } from './xenon-signals'

const { calendar, sessionDate } = streamingFixtureRequest()
const session = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!
const openMs = Date.parse(session.openAt)
const minuteIso = (minute: number, extraMs = 0) => new Date(openMs + minute * 60_000 + extraMs).toISOString()

const makeFill = (overrides: {
  readonly fillId: string
  readonly brokerOrderId?: string
  readonly accountId?: string
  readonly symbol: string
  readonly side: OrderSide
  readonly shares: string
  readonly priceMicros: string
  readonly feeMicros?: string
  readonly occurredAt: string
}): Fill => ({
  schemaVersion: legacyFillSchemaVersion,
  accountId: overrides.accountId ?? harnessAccountId,
  fillId: overrides.fillId,
  brokerOrderId: overrides.brokerOrderId ?? `order-${overrides.fillId}`,
  clientOrderId: `client-${overrides.brokerOrderId ?? `order-${overrides.fillId}`}`,
  symbol: overrides.symbol,
  side: overrides.side,
  quantityAtoms: (BigInt(overrides.shares) * quantityScale).toString(),
  priceAtoms: (BigInt(overrides.priceMicros) * 1_000n).toString(),
  feeMicros: overrides.feeMicros ?? '0',
  occurredAt: overrides.occurredAt,
})

const makeFilledOrder = (brokerOrderId: string, symbol: string, observedAt: string): Order => ({
  schemaVersion: legacyOrderV2SchemaVersion,
  accountId: harnessAccountId,
  brokerOrderId,
  clientOrderId: `client-${brokerOrderId}`,
  symbol,
  side: OrderSide.Buy,
  orderType: OrderType.Limit,
  timeInForce: TimeInForce.Day,
  quantityAtoms: (10n * quantityScale).toString(),
  filledQuantityAtoms: (10n * quantityScale).toString(),
  limitPriceMicros: '100000000',
  status: OrderStatus.Filled,
  observedAt,
})

const makeFixture = (options?: {
  readonly protocolDocument?: typeof candidateJevProtocolV60Document | typeof candidateJevProtocolV59Document
  readonly minute?: number
  readonly shortAllowed?: boolean
}) => {
  const minute = options?.minute ?? 90
  const document = options?.protocolDocument ?? candidateJevProtocolV60Document
  const origin = originatingXenonDecisionMinute(minute, 2, document) ?? minute
  const observedAt = minuteIso(minute + 1, 1_000)
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = basePortfolio.brokerState.account.accountId
  const brokerStateBase = {
    ...basePortfolio.brokerState,
    account: {
      ...basePortfolio.brokerState.account,
      equityMicros: '93005280000',
      cashMicros: '93005280000',
      buyingPowerMicros: '372021120000',
      observedAt,
    },
    positions: [],
    positionsObservedAt: observedAt,
    orders: [],
    ordersObservedAt: observedAt,
    unknownOrderCount: 0,
  }
  const stateHash = Result.getOrThrow(reconciledStateHash(brokerStateBase))
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      purpose: JevPurpose.Entry,
      concurrentDisjointPositions: true,
      brokerState: {
        ...brokerStateBase,
        reconciliation: {
          ...brokerStateBase.reconciliation,
          expectedHash: stateHash,
          observedHash: stateHash,
          reconciledAt: observedAt,
        },
      },
    }),
  )
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, document)
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    query,
    perSymbol(() => 0.002),
    100,
    perSymbol(() => 10_000),
  )
  const rawBars = raw.bars.map((bar) => {
    const close = Date.parse(bar.eventAt) === openMs + (origin - 30) * 60_000 ? 100 : 100.2
    const high = Math.max(bar.open, close) + 0.05
    const low = Math.min(bar.open, close) - 0.05
    return {
      ...bar,
      close,
      high,
      low,
      vwap: Number(((high + low) / 2).toFixed(4)),
      volume: 50_000,
    }
  })
  const rawQuotes = raw.quotes.map((quote) => ({
    ...quote,
    bidPrice: 100.18,
    askPrice: 100.22,
    bidSize: 5_000,
    askSize: 5_000,
  }))
  const rawTrades = raw.trades.map((trade) => ({ ...trade, price: 100.2 }))
  const { snapshot } = streamingFixtureFromRaw({ ...raw, bars: rawBars, quotes: rawQuotes, trades: rawTrades }, query)
  const { xenonHistory, equityShortEligibility } = v59SessionFixture(
    query.candidateSymbols,
    accountId,
    observedAt,
    openMs,
    options?.shortAllowed ?? false,
    true,
  )
  const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      protocol,
      snapshot,
      xenonHistory,
      equityShortEligibility,
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(observation.payload))
  return { snapshot, observation, owned, portfolio, protocol, accountId, observedAt }
}

const makeLossRoundTrip = (input: {
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly accountId: string
  readonly openedAt: string
  readonly closedAt: string
  readonly suffix: string
}): readonly Fill[] => {
  const openSide = input.side === 'LONG' ? OrderSide.Buy : OrderSide.Sell
  const closeSide = input.side === 'LONG' ? OrderSide.Sell : OrderSide.Buy
  return [
    makeFill({
      fillId: `open-${input.suffix}`,
      brokerOrderId: `ord-open-${input.suffix}`,
      accountId: input.accountId,
      symbol: input.symbol,
      side: openSide,
      shares: '100',
      priceMicros: input.side === 'LONG' ? '100000000' : '101000000',
      occurredAt: input.openedAt,
    }),
    makeFill({
      fillId: `close-${input.suffix}`,
      brokerOrderId: `ord-close-${input.suffix}`,
      accountId: input.accountId,
      symbol: input.symbol,
      side: closeSide,
      shares: '100',
      priceMicros: input.side === 'LONG' ? '99000000' : '102000000',
      occurredAt: input.closedAt,
    }),
  ]
}

const runBatchAndEvidence = (fixture: ReturnType<typeof makeFixture>, signalOptions?: JevTradingSignalOptions) => {
  const startedMs = Date.parse(fixture.observedAt)
  const expiresAt = new Date(startedMs + fixture.protocol.inferenceValidityMs).toISOString()
  const batch = Result.getOrThrow(
    prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, signalOptions),
  )
  const candidates = batch.plan.candidates.map((candidate) => {
    if (candidate.status === JevCandidatePlanStatus.Excluded) {
      return {
        symbol: candidate.symbol,
        status: JevCandidateResultStatus.Excluded as const,
      }
    }
    const req = candidate.request
    const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request))
    const v59Req = built.jevRequest as V59XenonJevRequest
    const response = makeV59Response(v59Req)
    const handoffMaterial = {
      schemaVersion: 'bayn.entry-handoff.v6' as const,
      requestId: req.requestId,
      inputHash: req.requestHash,
      visualRequestHash: built.chartHash,
      recordedAt: new Date(startedMs + 20).toISOString(),
      disposition: {
        status: 'READY' as const,
        jevRequest: v59Req,
        jevRequestHash: built.jevRequestHash,
      },
    }
    const handoff = {
      ...handoffMaterial,
      handoffHash: Result.getOrThrow(canonicalHashV1Result(handoffMaterial)),
    }
    const receipt = Result.getOrThrow(
      makeJevEvaluationReceipt(req, {
        schemaVersion: 'bayn.jev-evaluation-receipt.v3',
        requestId: req.requestId,
        startedAt: new Date(startedMs + 10).toISOString(),
        completedAt: new Date(startedMs + 150).toISOString(),
        outcome: {
          status: JevOutcome.Completed,
          completion: {
            handoff,
            completedAt: new Date(startedMs + 140).toISOString(),
            jev: {
              status: 'RECEIVED' as const,
              inference: {
                requestHash: built.jevRequestHash,
                responseHash: Result.getOrThrow(canonicalHashV1Result(response)),
                startedAt: new Date(startedMs + 30).toISOString(),
                completedAt: new Date(startedMs + 130).toISOString(),
                response,
              },
            },
          },
        },
      }),
    )
    const resolution = Result.getOrThrow(
      makeJevResolution(req, receipt, {
        schemaVersion: 'bayn.jev-evaluation-resolution.v1',
        requestId: req.requestId,
        status: JevResolutionStatus.Recorded,
        receiptHash: receipt.receiptHash,
      }),
    )
    return {
      status: JevCandidateResultStatus.Resolved as const,
      symbol: candidate.symbol,
      requestId: req.requestId,
      receipt,
      resolution,
    }
  })
  const decidedAt = new Date(startedMs + 200).toISOString()
  const batchResult = Result.getOrThrow(
    makeJevBatchResult(batch.plan, {
      schemaVersion: 'bayn.jev-batch-result.v1',
      batchId: batch.plan.batchId,
      completedAt: decidedAt,
      candidates,
    }),
  )
  return {
    plan: batch.plan,
    evidence: {
      observation: fixture.observation.payload,
      batchPlan: batch.plan,
      batchResult,
      decidedAt,
    },
  }
}

describe('V60 causal fee-aware reentry ledger cross-layer agreement', () => {
  test('xenonEntryOrdersWithFeatures fails closed on reentry error even when there are zero ENTER orders', () => {
    const emptyMinuteFixture = makeFixture({ minute: 5, shortAllowed: false })
    const failed = xenonEntryOrdersWithFeatures(emptyMinuteFixture.owned.verified, {
      graceMinutes: 2,
      sessionClosedRoundTripsError: { _tag: 'SessionReentryError', message: 'corrupt session ledger' },
    })
    expect(Result.isFailure(failed)).toBe(true)
    if (Result.isFailure(failed)) {
      expect(failed.failure.message).toContain('corrupt session ledger')
    }

    const crossZeroFills = [
      makeFill({
        fillId: 'cz-no-enter-1',
        accountId: emptyMinuteFixture.accountId,
        symbol: 'NVDA',
        side: OrderSide.Buy,
        shares: '10',
        priceMicros: '100000000',
        occurredAt: minuteIso(1),
      }),
      makeFill({
        fillId: 'cz-no-enter-2',
        accountId: emptyMinuteFixture.accountId,
        symbol: 'NVDA',
        side: OrderSide.Sell,
        shares: '20',
        priceMicros: '101000000',
        occurredAt: minuteIso(2),
      }),
    ]
    const crossZeroResult = xenonEntryOrdersWithFeatures(emptyMinuteFixture.owned.verified, {
      graceMinutes: 2,
      sessionFills: crossZeroFills,
    })
    expect(Result.isFailure(crossZeroResult)).toBe(true)
    if (Result.isFailure(crossZeroResult)) {
      expect(crossZeroResult.failure.message).toContain('flips position across zero')
    }
  })

  test('foreign-account losing fills do not block own account across xenon-signals, trading-signals, and decision', () => {
    const probe = makeFixture({ minute: 90, shortAllowed: false })
    const baseline = Result.getOrThrow(xenonEntryOrdersWithFeatures(probe.owned.verified, { graceMinutes: 2 }))
    const candidate = baseline[0]!.order
    const foreignFills = makeLossRoundTrip({
      symbol: candidate.symbol,
      side: candidate.side,
      accountId: 'other-paper-account',
      openedAt: minuteIso(20),
      closedAt: minuteIso(50),
      suffix: 'foreign',
    })

    const fx = makeFixture({ minute: 90, shortAllowed: false })
    const signalsWithForeign = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(fx.owned.verified, { graceMinutes: 2, sessionFills: foreignFills }),
    )
    expect(signalsWithForeign.map((ctx) => ctx.order.symbol)).toContain(candidate.symbol)

    const { plan, evidence } = runBatchAndEvidence(fx, { sessionFills: foreignFills })
    const reqSymbols = plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested).map((c) => c.symbol)
    expect(reqSymbols).toContain(candidate.symbol)

    const target = Result.getOrThrow(decideJevEntry(evidence, { sessionFills: foreignFills }))
    expect(target.sessionClosedRoundTrips).toBeUndefined()
  })

  test('compileObserveStrategyDecision enforces inclusive pricingAt fill, late fee update, and fails closed when sessionFills missing with filled orders', async () => {
    const fx = makeFixture({ minute: 90, shortAllowed: false })
    const options = { featureFlags: resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true }) }
    const baseline = runBatchAndEvidence(fx, options)
    const selectedTarget = Result.getOrThrow(decideJevEntry(baseline.evidence, options))
    const selectedSymbol = selectedTarget.selectedSymbols[0]!
    const selectedPlan = selectedTarget.exitPolicy.plans[selectedSymbol]!
    const selectedSide: 'LONG' | 'SHORT' = isShortExitPlan(selectedPlan) ? 'SHORT' : 'LONG'
    const strategy = makeJevStrategyRuntime(fx.protocol, provenance)
    const policy = Result.getOrThrow(strategyExecutionRiskPolicy(harnessAccountId, strategy, BrokerEnvironment.Sandbox))
    const evaluatedAt = fx.observedAt
    const evaluatedAtMs = Date.parse(evaluatedAt)
    const refreshedAt = new Date(evaluatedAtMs + 250).toISOString()

    const runCompile = (opts: {
      readonly initialOrders?: readonly Order[]
      readonly initialFills?: readonly Fill[]
      readonly stopped?: 'initial' | 'refreshed' | 'retained'
      readonly postedFee?: boolean
      readonly refreshedOrders?: readonly Order[]
      readonly refreshedFills?: readonly Fill[]
    }) => {
      const testCycle = Schema.decodeUnknownSync(
        AutonomousCycleSchema,
        strictParseOptions,
      )({
        ...nativeJevCycleDraft(candidateJevProtocolV60Document, calendar, harnessAccountId, 'a'.repeat(64)),
        state: CycleState.Active,
        bindings: {},
        stateVersion: 1,
        createdAt: evaluatedAt,
        updatedAt: evaluatedAt,
      })
      const initialRecBase = reconciliationResultAt(
        evaluatedAt,
        0,
        0,
        [],
        opts.initialOrders ?? [],
        Authority.Execution,
      )
      const sessionStoppedSides = [{ symbol: selectedSymbol, side: selectedSide, stoppedAt: minuteIso(85) }]
      const initialRec = {
        ...(opts.stopped === 'initial' || opts.stopped === 'retained' ? { sessionStoppedSides } : {}),
        ...initialRecBase,
        riskContext: { ...initialRecBase.riskContext, tradingDate: sessionDate },
        ...(opts.initialFills === undefined ? {} : { sessionFills: opts.initialFills }),
      }
      const refreshedRecBase = reconciliationResultAt(
        refreshedAt,
        0,
        0,
        [],
        opts.refreshedOrders ?? [],
        Authority.Execution,
      )
      const refreshedRec = {
        ...(opts.stopped === 'refreshed' ? { sessionStoppedSides } : {}),
        ...(opts.postedFee === true
          ? {
              sessionEquityFees: [
                {
                  accountId: harnessAccountId,
                  activityId: 'posted-fee',
                  date: sessionDate,
                  availableAt: evaluatedAt,
                  netAmountMicros: '-1500000',
                },
              ],
            }
          : {}),
        ...refreshedRecBase,
        riskContext: { ...refreshedRecBase.riskContext, tradingDate: sessionDate },
        ...(opts.refreshedFills === undefined ? {} : { sessionFills: opts.refreshedFills }),
      }
      const input = {
        authorityGenerationHash: 'a'.repeat(64),
        cycle: testCycle,
        executionModel: candidateJevProtocolV60Document.executionModel,
        policy,
        strategy,
        reconcile: Effect.succeed(initialRec),
        reconcileForPricing: () =>
          Effect.succeed({
            reconciliation: opts.stopped === 'retained' ? initialRec : refreshedRec,
            freshUntil: evaluatedAtMs + 30_000,
          }),
        intradayMarketData: {
          check: Effect.void,
          loadSnapshot: () => Effect.succeed(fx.snapshot),
          verifyReference: () => Effect.die('unused'),
        },
      }
      const prep = Result.getOrThrow(prepareObserveDecisionReads(input))
      return Effect.runPromise(
        TestClock.setTime(evaluatedAtMs).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              const read = yield* readObserveDecisionFacts(input, prep, Authority.Execution)
              const sessionBinding = yield* Effect.fromResult(prepareExecutionSessionBinding(input, read.facts))
              return yield* compileObserveStrategyDecision(
                input,
                read.facts,
                sessionBinding,
                Authority.Execution,
                read.portfolio,
                () => Effect.succeed({ snapshot: fx.snapshot, decision: selectedTarget }),
              )
            }),
          ),
          Effect.result,
          Effect.provideService(BrokerRead, {
            ...(shortEntryBrokerReads(
              fx.portfolio.brokerState.account,
              evaluatedAt,
            ) as unknown as BrokerRead['Service']),
            marketCalendar: (query) =>
              Effect.succeed({
                value: calendar,
                evidence: {
                  requestId: 'cal',
                  status: 200,
                  contentHash: 'f'.repeat(64),
                  observedAt: evaluatedAt,
                  query,
                },
              }),
          }),
          Effect.provideService(CandidateObservationStore, {
            record: () => Effect.die('unexpected write'),
            latestJevWindowEnd: () => Effect.succeed(Option.none()),
          }),
          Effect.provide(entryInferenceFixtureLayer),
          Effect.provideService(JevBatchStore, {
            read: () => Effect.succeed(null),
            pending: () => Effect.succeed([]),
            begin: () => Effect.die('unexpected'),
            finish: () => Effect.die('unexpected'),
            complete: () => Effect.die('unexpected'),
          }),
          Effect.provideService(JevEvaluationStore, {
            read: () => Effect.succeed(null),
            recordAll: () => Effect.die('unexpected'),
            abandon: () => Effect.die('unexpected'),
          }),
          Effect.provideService(JevClient, { evaluate: () => Effect.die('unexpected') }),
          Effect.provideService(BaynFeatureFlagsService, {
            evaluateBoolean: (flagKey) =>
              Effect.succeed(featureFlagValueFromSnapshot(defaultBaynFeatureFlags, flagKey)),
            snapshot: Effect.succeed(defaultBaynFeatureFlags),
          }),
          Effect.provide(TestClock.layer()),
          Effect.provide(Logger.layer([])),
        ),
      )
    }

    // 1. Late closing fill at EXACT pricingAt (evaluatedAt) must be included and block reentry.
    const exactCutoffLoss = makeLossRoundTrip({
      symbol: selectedSymbol,
      side: selectedSide,
      accountId: harnessAccountId,
      openedAt: minuteIso(80),
      closedAt: evaluatedAt,
      suffix: 'exact-cutoff',
    })
    const exactBlock = await runCompile({ initialFills: [], refreshedFills: exactCutoffLoss })
    expect(exactBlock).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'ObserveDecisionAwaitingSignal',
        readiness: { reason: DecisionReadinessReason.NoEligibleCandidate },
      },
    })

    // 2. Late explicit fee update turning a Stage 1 net win into a Stage 2 net loss blocks reentry.
    const openSide = selectedSide === 'LONG' ? OrderSide.Buy : OrderSide.Sell
    const closeSide = selectedSide === 'LONG' ? OrderSide.Sell : OrderSide.Buy
    const winGrossFills = [
      makeFill({
        fillId: 'fee-upd-open',
        brokerOrderId: 'ord-fee-upd-open',
        symbol: selectedSymbol,
        side: openSide,
        shares: '100',
        priceMicros: selectedSide === 'LONG' ? '100000000' : '100010000',
        feeMicros: '0',
        occurredAt: minuteIso(70),
      }),
      makeFill({
        fillId: 'fee-upd-close',
        brokerOrderId: 'ord-fee-upd-close',
        symbol: selectedSymbol,
        side: closeSide,
        shares: '100',
        priceMicros: selectedSide === 'LONG' ? '100010000' : '100000000',
        feeMicros: '0',
        occurredAt: minuteIso(75),
      }),
    ]
    const updatedLossFills = [winGrossFills[0]!, { ...winGrossFills[1]!, feeMicros: '1500000' }]
    const feeUpdateBlock = await runCompile({ initialFills: winGrossFills, refreshedFills: updatedLossFills })
    expect(feeUpdateBlock).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'ObserveDecisionAwaitingSignal',
        readiness: { reason: DecisionReadinessReason.NoEligibleCandidate },
      },
    })

    const admitted = await runCompile({ initialFills: winGrossFills, refreshedFills: winGrossFills })
    expect(admitted).toMatchObject({ _tag: 'Success' })
    const blocked = {
      _tag: 'Failure',
      failure: {
        _tag: 'ObserveDecisionAwaitingSignal',
        readiness: { reason: DecisionReadinessReason.NoEligibleCandidate },
      },
    }
    expect(
      await runCompile({ initialFills: winGrossFills, refreshedFills: winGrossFills, postedFee: true }),
    ).toMatchObject(blocked)
    expect(await runCompile({ initialFills: winGrossFills, refreshedFills: [] })).toMatchObject(blocked)
    for (const stopped of ['refreshed', 'retained', 'initial'] as const) {
      expect(await runCompile({ initialFills: winGrossFills, refreshedFills: winGrossFills, stopped })).toMatchObject({
        _tag: 'Failure',
        failure: {
          _tag: 'OperationalError',
          message: 'Selected symbol entered post-stop cooldown during Jev inference',
        },
      })
    }

    // 3. Missing sessionFills with positive filled broker order fails closed (never silent empty).
    const filledOrder = makeFilledOrder('ord-prior-filled', selectedSymbol, minuteIso(50))
    const missingInitial = await runCompile({ initialOrders: [filledOrder], refreshedFills: [] })
    expect(missingInitial).toMatchObject({ _tag: 'Failure', failure: { _tag: 'OperationalError' } })

    const missingRefreshed = await runCompile({ initialFills: [], refreshedOrders: [filledOrder] })
    expect(missingRefreshed).toMatchObject({ _tag: 'Failure', failure: { _tag: 'OperationalError' } })
  })

  test('cold replay reproduces multi-partial V60 target and V59 ignores sessionFills', () => {
    const probe = makeFixture({ minute: 90, shortAllowed: false })
    const loser = Result.getOrThrow(xenonEntryOrdersWithFeatures(probe.owned.verified, { graceMinutes: 2 }))[0]!.order
    const openSide = loser.side === 'LONG' ? OrderSide.Buy : OrderSide.Sell
    const closeSide = loser.side === 'LONG' ? OrderSide.Sell : OrderSide.Buy
    const partialLossFills: readonly Fill[] = [
      makeFill({
        fillId: 'mp-open-1',
        brokerOrderId: 'ord-mp-open',
        accountId: probe.accountId,
        symbol: loser.symbol,
        side: openSide,
        shares: '40',
        priceMicros: loser.side === 'LONG' ? '100000000' : '101000000',
        occurredAt: minuteIso(30),
      }),
      makeFill({
        fillId: 'mp-open-2',
        brokerOrderId: 'ord-mp-open',
        accountId: probe.accountId,
        symbol: loser.symbol,
        side: openSide,
        shares: '60',
        priceMicros: loser.side === 'LONG' ? '100000000' : '101000000',
        occurredAt: minuteIso(30, 500),
      }),
      makeFill({
        fillId: 'mp-close-1',
        brokerOrderId: 'ord-mp-close',
        accountId: probe.accountId,
        symbol: loser.symbol,
        side: closeSide,
        shares: '70',
        priceMicros: loser.side === 'LONG' ? '99500000' : '101500000',
        occurredAt: minuteIso(45),
      }),
      makeFill({
        fillId: 'mp-close-2',
        brokerOrderId: 'ord-mp-close',
        accountId: probe.accountId,
        symbol: loser.symbol,
        side: closeSide,
        shares: '30',
        priceMicros: loser.side === 'LONG' ? '99500000' : '101500000',
        occurredAt: minuteIso(45, 500),
      }),
    ]
    const v60Fx = makeFixture({ minute: 90, shortAllowed: false })
    const { plan, evidence } = runBatchAndEvidence(v60Fx, { sessionFills: partialLossFills })
    const target = Result.getOrThrow(decideJevEntry(evidence, { sessionFills: partialLossFills }))
    const coldTarget = JSON.parse(JSON.stringify(target))
    expect(Result.isSuccess(Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(coldTarget))).toBe(
      true,
    )
    expect(
      Result.isSuccess(
        reproduceJevTradingSignalBatchEvidence(
          JSON.parse(JSON.stringify(v60Fx.observation.payload)),
          JSON.parse(JSON.stringify(plan)),
          { sessionFills: partialLossFills },
        ),
      ),
    ).toBe(true)

    // Injecting closedMinute-only trip fails cold replay.
    const tamperedMinute = {
      ...coldTarget,
      sessionClosedRoundTrips: [{ symbol: loser.symbol, side: loser.side, netPnlMicros: '-1000', closedMinute: 45 }],
    }
    expect(Result.isFailure(Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(tamperedMinute))).toBe(
      true,
    )

    // V59 ignores sessionFills completely (immutable replay parity).
    const v59Fx = makeFixture({ protocolDocument: candidateJevProtocolV59Document, minute: 90, shortAllowed: false })
    const v59ForeignOrLoss = makeLossRoundTrip({
      symbol: loser.symbol,
      side: loser.side,
      accountId: v59Fx.accountId,
      openedAt: minuteIso(20),
      closedAt: minuteIso(50),
      suffix: 'v59',
    })
    const v59Signals = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(v59Fx.owned.verified, { graceMinutes: 2, sessionFills: v59ForeignOrLoss }),
    )
    expect(v59Signals.map((ctx) => ctx.order.symbol)).toContain(loser.symbol)
  })

  test('overnight carry losing close blocks candidate selection before Jev inference and preserves cold replay', () => {
    const probe = makeFixture({ minute: 90, shortAllowed: false })
    const baselineOrders = Result.getOrThrow(xenonEntryOrdersWithFeatures(probe.owned.verified, { graceMinutes: 2 }))
    const loser = baselineOrders[0]!.order
    const openSide = loser.side === 'LONG' ? OrderSide.Buy : OrderSide.Sell
    const closeSide = loser.side === 'LONG' ? OrderSide.Sell : OrderSide.Buy
    const priorDate = '2026-09-03'
    const carryFill = makeFill({
      fillId: 'carry-int-open',
      brokerOrderId: 'ord-carry-int-open',
      accountId: probe.accountId,
      symbol: loser.symbol,
      side: openSide,
      shares: '100',
      priceMicros: loser.side === 'LONG' ? '100000000' : '102000000',
      occurredAt: `${priorDate}T19:55:00.000Z`,
    })
    const todayClosePart1 = makeFill({
      fillId: 'carry-int-close-1',
      brokerOrderId: 'ord-carry-int-close',
      accountId: probe.accountId,
      symbol: loser.symbol,
      side: closeSide,
      shares: '40',
      priceMicros: loser.side === 'LONG' ? '98500000' : '103500000',
      occurredAt: minuteIso(40),
    })
    const todayClosePart2 = makeFill({
      fillId: 'carry-int-close-2',
      brokerOrderId: 'ord-carry-int-close',
      accountId: probe.accountId,
      symbol: loser.symbol,
      side: closeSide,
      shares: '60',
      priceMicros: loser.side === 'LONG' ? '98200000' : '103800000',
      occurredAt: minuteIso(41),
    })
    // Intervening winning round trip on a different symbol must not clear the losing symbol's block.
    const otherSymbol = loser.symbol === 'AAPL' ? 'MSFT' : 'AAPL'
    const interveningFills: readonly Fill[] = [
      makeFill({
        fillId: 'int-other-open',
        brokerOrderId: 'ord-int-other-open',
        accountId: probe.accountId,
        symbol: otherSymbol,
        side: OrderSide.Buy,
        shares: '10',
        priceMicros: '100000000',
        occurredAt: minuteIso(50),
      }),
      makeFill({
        fillId: 'int-other-close',
        brokerOrderId: 'ord-int-other-close',
        accountId: probe.accountId,
        symbol: otherSymbol,
        side: OrderSide.Sell,
        shares: '10',
        priceMicros: '102000000',
        occurredAt: minuteIso(55),
      }),
    ]
    const sessionFills = [todayClosePart1, todayClosePart2, ...interveningFills]
    const sessionPriorFills = [carryFill]
    const opts = { sessionFills, sessionPriorFills }

    const { plan, evidence } = runBatchAndEvidence(probe, opts)
    const requested = plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
    expect(requested.length).toBeGreaterThan(0)
    expect(requested.map((c) => c.symbol)).not.toContain(loser.symbol)
    expect(Result.isFailure(makeJevTradingSignalRequest(probe.observation.payload, loser.symbol, opts))).toBe(true)
    expect(Result.isSuccess(makeJevTradingSignalRequest(probe.observation.payload, requested[0]!.symbol, opts))).toBe(
      true,
    )
    const target = Result.getOrThrow(decideJevEntry(evidence, opts))
    expect(target.selectedSymbols).not.toContain(loser.symbol)
    expect(target.sessionClosedRoundTrips?.some((t) => t.symbol === loser.symbol && BigInt(t.netPnlMicros) < 0n)).toBe(
      true,
    )
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(JSON.parse(JSON.stringify(target))),
      ),
    ).toBe(true)
  })

  test('same-quote exact-boundary retry and stale terminal order fail closed at candidate selection', () => {
    const probe = makeFixture({ minute: 90, shortAllowed: false })
    const loser = Result.getOrThrow(xenonEntryOrdersWithFeatures(probe.owned.verified, { graceMinutes: 2 }))[0]!.order
    const exactBoundaryLoss = makeLossRoundTrip({
      symbol: loser.symbol,
      side: loser.side,
      accountId: probe.accountId,
      openedAt: minuteIso(70),
      closedAt: probe.observedAt,
      suffix: 'exact-retry',
    })
    const expiresAt = new Date(Date.parse(probe.observedAt) + probe.protocol.inferenceValidityMs).toISOString()

    const exact = { sessionFills: exactBoundaryLoss }
    const batch = Result.getOrThrow(prepareJevTradingSignalBatch(probe.owned, expiresAt, JevBatchPlanVersion.V8, exact))
    const requested = batch.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
    expect(requested.length).toBeGreaterThan(0)
    expect(requested.map((c) => c.symbol)).not.toContain(loser.symbol)
    expect(batch.plan.sessionReentry).toEqual({ sessionClosedRoundTrips: [], sessionIncompleteSymbols: [loser.symbol] })
    const orders = Result.getOrThrow(xenonEntryOrdersWithFeatures(probe.owned.verified, { graceMinutes: 2, ...exact }))
    expect(orders.map(({ order }) => order.symbol)).not.toContain(loser.symbol)

    // Stale terminal Filled order with filledQuantityAtoms='0' is rejected by both decodeJevPortfolio
    // and directly at xenonEntryOrdersWithFeatures before any Jev request.
    const baseStaleFx = makeFixture({ minute: 90, shortAllowed: false })
    const staleOrder: Order = {
      ...makeFilledOrder('ord-stale-sel', loser.symbol, baseStaleFx.observedAt),
      accountId: baseStaleFx.accountId,
      intentId: 'd'.repeat(64),
      filledQuantityAtoms: '0',
      status: OrderStatus.Filled,
    }
    const staleBrokerStateBase = {
      ...baseStaleFx.portfolio.brokerState,
      orders: [staleOrder],
      ordersObservedAt: baseStaleFx.observedAt,
    }
    const staleStateHash = Result.getOrThrow(reconciledStateHash(staleBrokerStateBase))
    expect(
      Result.isFailure(
        decodeJevPortfolio({
          purpose: JevPurpose.Entry,
          brokerState: {
            ...staleBrokerStateBase,
            reconciliation: {
              ...staleBrokerStateBase.reconciliation,
              expectedHash: staleStateHash,
              observedHash: staleStateHash,
              reconciledAt: baseStaleFx.observedAt,
            },
          },
          concurrentDisjointPositions: true,
        }),
      ),
    ).toBe(true)
    const staleSignalResult = xenonEntryOrdersWithFeatures(
      {
        ...baseStaleFx.owned.verified,
        portfolio: {
          ...baseStaleFx.owned.verified.portfolio,
          brokerState: {
            ...baseStaleFx.owned.verified.portfolio.brokerState,
            orders: [staleOrder],
          },
        },
      },
      { graceMinutes: 2, sessionFills: [] },
    )
    expect(Result.isFailure(staleSignalResult)).toBe(true)
    if (Result.isFailure(staleSignalResult)) {
      expect(staleSignalResult.failure.message).toContain('Stale terminal order status')
    }
  })

  test('compileObserveStrategyDecision deduplicates resolveCausalSessionReentry and gate when reconciliation is unchanged with no post-initialCut activity, and re-evaluates when a late fill exists', async () => {
    const fx = makeFixture({ minute: 90, shortAllowed: false })
    const options = { featureFlags: resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true }) }
    const baseline = runBatchAndEvidence(fx, options)
    const selectedTarget = Result.getOrThrow(decideJevEntry(baseline.evidence, options))
    const selectedSymbol = selectedTarget.selectedSymbols[0]!
    const selectedPlan = selectedTarget.exitPolicy.plans[selectedSymbol]!
    const selectedSide: 'LONG' | 'SHORT' = isShortExitPlan(selectedPlan) ? 'SHORT' : 'LONG'
    const strategy = makeJevStrategyRuntime(fx.protocol, provenance)
    const policy = Result.getOrThrow(strategyExecutionRiskPolicy(harnessAccountId, strategy, BrokerEnvironment.Sandbox))
    const evaluatedAt = fx.observedAt
    const evaluatedAtMs = Date.parse(evaluatedAt)
    const pricingAt = new Date(evaluatedAtMs + 250).toISOString()

    const runUnchangedReconciliation = async (sessionFills: readonly Fill[]) => {
      const testCycle = Schema.decodeUnknownSync(
        AutonomousCycleSchema,
        strictParseOptions,
      )({
        ...nativeJevCycleDraft(candidateJevProtocolV60Document, calendar, harnessAccountId, 'a'.repeat(64)),
        state: CycleState.Active,
        bindings: {},
        stateVersion: 1,
        createdAt: evaluatedAt,
        updatedAt: evaluatedAt,
      })
      const baseRec = reconciliationResultAt(evaluatedAt, 0, 0, [], [], Authority.Execution)
      const sharedRec = {
        ...baseRec,
        riskContext: { ...baseRec.riskContext, tradingDate: sessionDate },
        sessionFills,
      }
      const input = {
        authorityGenerationHash: 'a'.repeat(64),
        cycle: testCycle,
        executionModel: candidateJevProtocolV60Document.executionModel,
        policy,
        strategy,
        reconcile: Effect.succeed(sharedRec),
        reconcileForPricing: () =>
          Effect.gen(function* () {
            yield* TestClock.adjust('250 millis')
            return { reconciliation: sharedRec, freshUntil: evaluatedAtMs + 30_000 }
          }),
        intradayMarketData: {
          check: Effect.void,
          loadSnapshot: () => Effect.succeed(fx.snapshot),
          verifyReference: () => Effect.die('unused'),
        },
      }
      const prep = Result.getOrThrow(prepareObserveDecisionReads(input))
      const resolveSpy = spyOn(sessionReentryPolicy, 'resolveCausalSessionReentry')
      const gateSpy = spyOn(sessionReentryPolicy, 'evaluateResolvedSessionReentryGate')
      try {
        const outcome = await Effect.runPromise(
          TestClock.setTime(evaluatedAtMs).pipe(
            Effect.andThen(
              Effect.gen(function* () {
                const read = yield* readObserveDecisionFacts(input, prep, Authority.Execution)
                const sessionBinding = yield* Effect.fromResult(prepareExecutionSessionBinding(input, read.facts))
                return yield* compileObserveStrategyDecision(
                  input,
                  read.facts,
                  sessionBinding,
                  Authority.Execution,
                  read.portfolio,
                  () => Effect.succeed({ snapshot: fx.snapshot, decision: selectedTarget }),
                )
              }),
            ),
            Effect.result,
            Effect.provideService(BrokerRead, {
              ...(shortEntryBrokerReads(
                fx.portfolio.brokerState.account,
                evaluatedAt,
              ) as unknown as BrokerRead['Service']),
              marketCalendar: (query) =>
                Effect.succeed({
                  value: calendar,
                  evidence: {
                    requestId: 'cal',
                    status: 200,
                    contentHash: 'f'.repeat(64),
                    observedAt: evaluatedAt,
                    query,
                  },
                }),
            }),
            Effect.provideService(CandidateObservationStore, {
              record: () => Effect.die('unexpected write'),
              latestJevWindowEnd: () => Effect.succeed(Option.none()),
            }),
            Effect.provide(entryInferenceFixtureLayer),
            Effect.provideService(JevBatchStore, {
              read: () => Effect.succeed(null),
              pending: () => Effect.succeed([]),
              begin: () => Effect.die('unexpected'),
              finish: () => Effect.die('unexpected'),
              complete: () => Effect.die('unexpected'),
            }),
            Effect.provideService(JevEvaluationStore, {
              read: () => Effect.succeed(null),
              recordAll: () => Effect.die('unexpected'),
              abandon: () => Effect.die('unexpected'),
            }),
            Effect.provideService(JevClient, { evaluate: () => Effect.die('unexpected') }),
            Effect.provideService(BaynFeatureFlagsService, {
              evaluateBoolean: (flagKey) =>
                Effect.succeed(featureFlagValueFromSnapshot(defaultBaynFeatureFlags, flagKey)),
              snapshot: Effect.succeed(defaultBaynFeatureFlags),
            }),
            Effect.provide(TestClock.layer()),
            Effect.provide(Logger.layer([])),
          ),
        )
        return {
          outcome,
          resolveCalls: resolveSpy.mock.calls.length,
          gateCalls: gateSpy.mock.calls.length,
        }
      } finally {
        resolveSpy.mockRestore()
        gateSpy.mockRestore()
      }
    }

    // 1. Unchanged reconciliation with no post-initialCut fills -> resolves once and evaluates gate once per symbol.
    const clean = await runUnchangedReconciliation([])
    expect(clean.resolveCalls).toBe(1)
    expect(clean.gateCalls).toBe(selectedTarget.selectedSymbols.length)

    // 2. Prior loss before initialCut on unchanged reconciliation -> resolves once and still blocks reentry.
    const priorLoss = makeLossRoundTrip({
      symbol: selectedSymbol,
      side: selectedSide,
      accountId: harnessAccountId,
      openedAt: minuteIso(75),
      closedAt: minuteIso(85),
      suffix: 'prior-loss-dedup',
    })
    const blockedPrior = await runUnchangedReconciliation(priorLoss)
    expect(blockedPrior.resolveCalls).toBe(1)
    expect(blockedPrior.gateCalls).toBe(1)
    expect(blockedPrior.outcome).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'ObserveDecisionAwaitingSignal',
        readiness: { reason: DecisionReadinessReason.NoEligibleCandidate },
      },
    })

    // 3. Synthetic round trip timestamped strictly between initialCut and pricingAt -> must NOT deduplicate and still blocks at pricingAt.
    const lateLoss = makeLossRoundTrip({
      symbol: selectedSymbol,
      side: selectedSide,
      accountId: harnessAccountId,
      openedAt: new Date(evaluatedAtMs + 100).toISOString(),
      closedAt: pricingAt,
      suffix: 'late-between-cuts',
    })
    const blockedLate = await runUnchangedReconciliation(lateLoss)
    expect(blockedLate.resolveCalls).toBe(2)
    expect(blockedLate.outcome).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'ObserveDecisionAwaitingSignal',
        readiness: { reason: DecisionReadinessReason.NoEligibleCandidate },
      },
    })
  })
})
