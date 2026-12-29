import { atTestTime } from '../effect-test-support'
import {
  cycleStoreFixture,
  noProtection,
  withFixtureIntentStore,
  withFixtureMutationStore,
} from '../testing/execution-stores.test-support'
import { makeEntryAblationRuntime } from '../intraday-replay/strategy'
import { buildResearchMutationCycleDecision } from '../intraday-replay/decision-builder'
import { entryAblationStrategyIdentity, makeEntryAblationPolicy } from '../jev/entry-ablation-policy'
import {
  ExecutionDecisionDocumentSchema,
  type CycleDecisionDocument,
  decodeExecutionDecisionDocument,
  makeExecutionDecisionDocument,
} from '../shadow-decision-contract'
import { makeIntradayMomentumDefinition } from '../strategy/intraday-momentum/test-support'
import {
  decodeIntradayMomentumProtocol,
  defaultIntradayMomentumProtocolDocument,
} from '../strategy/intraday-momentum/protocol'
import { strictParseOptions } from '../schemas'
import { withProviderSessions } from '../testing/market-calendar-fixture'
import { currentEquityMarketProfile as equityMarketProfile } from '../jev/markets'
import { CandidateObservationStore } from './candidate-observation'
import { streamingFixtureFromRaw, fixtureStreamingReference } from '../testing/streaming-market-fixture'
import { describe, expect, test } from 'bun:test'
import { Cause, Clock, Deferred, Effect, Exit, Fiber, Option, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { fixtureProtocol, fixtureRuntime } from '../testing/runtime-fixtures'
import { JevBatchStore, retainJevBatchPreparation, type JevBatchEvidence } from '../jev/batch-evaluation'
import { JevBatchPlanVersion } from '../jev/batch'
import { JevInferenceWorkStore } from '../jev/inference-work'
import { makeOwnedJevObservation } from '../jev/observation'
import { jevObservationQuery } from '../jev/runtime'
import { prepareJevTradingSignalBatch } from '../jev/trading-signals'
import { makeExecutionRiskPolicy, strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { decodeJevPortfolio, JevPurpose } from '../jev/portfolio'
import { nativeJevBatchResult } from '../jev/native.test-support'
import { makeJevDefinition } from '../jev/decision'
import { jevBehaviorHash } from '../jev/protocol'
import { CycleDecisionBuildError } from '../cycle/runner/model'
import { runAutonomousCyclePass } from '../cycle/runner/program'
import type { ObserveDecisionRuntime, RecoveryFirstCycleDriver } from './model'
import { mutationDecisionBuilder, reconciliationForPreparation } from './recovery-driver'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { BrokerRead, type BrokerReadShape, type MarketCalendarObservation } from '../broker/alpaca/model'
import { unusedAssetBySymbol } from '../broker/alpaca-test-support'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import { orderRequestBody } from '../broker/alpaca-mutations/decisions'
import { BrokerEnvironment } from '../broker/identity'
import { CycleState, CycleTerminalReason, AutonomousCycleSchema } from '../cycle/model'
import { makeStrategyProtocolHash } from '../contracts.test-support'
import { CycleStore, type CycleStoreShape } from '../cycle/store/model'
import {
  AuthorityGenerationStore,
  type AuthorityGenerationStoreShape,
  type ReconciliationStoreShape,
} from '../db/execution-store/contract'
import { operationalError } from '../errors'
import { planExecutionIntent, type StoredIntent } from '../execution/intents/domain'
import { MutationEventType, type MutationEvent } from '../execution/mutations/model'
import { WriterFence, type WriterFenceService } from '../execution/writer-fence'
import { canonicalHashV1Result } from '../hash'
import {
  IntradaySnapshotPurpose,
  type IntradayMarketDataService,
  type IntradaySnapshotRequest,
} from '../market-data/intraday/model'
import { marketDataOperationError } from '../market-data/errors'
import { unusedEntryExpiresAt } from '../cycle/entry-admission'
import { decideDecisionBinding } from '../cycle/store/decisions'
import { constructStreamingSnapshot, type StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { intradayMomentumBehaviorHash } from '../strategy/intraday-momentum/decision'
import { makeJevMarketTestSnapshot as makeIntradayMomentumTestSnapshot } from '../testing/jev-market-fixture'
import {
  buildMutationShadowCycleDecision,
  prepareClosingExecutionCycleDecision,
  prepareObserveDecisionReads,
  readObserveDecisionFacts,
} from './decision-builder'
import { compileObserveStrategyDecision, prepareExecutionSessionBinding } from './decision-builder/entry-observation'
import { shortEligibilityFixture } from '../execution/equity-short.test-support'
import { decideJevEntry } from '../jev/decision'
import { nativeJevDecisionEvidence, nativeJevFixture } from '../jev/native.test-support'
import {
  makeMutationAutonomousCycleStartup as makeMutationAutonomousCycleStartupProduction,
  prepareObserveStartup,
} from './startup'
import {
  Authority,
  IntentState,
  KillState,
  OrderSide,
  OrderStatus,
  OrderType,
  RiskOutcome,
  TerminalOutcome,
  TimeInForce,
  type Order,
  type Position,
} from '../execution/contracts'
import type { ReconciliationPassResult } from '../reconciler'
import { TargetPlanStatus } from '../target-planner/index'
import { currentUtcInstant, utcInstantFromEpochMillis } from '../time'
import type { IsoDate } from '../types'
import {
  signalDate,
  accountId,
  decodeFixtureCycle,
  generationHash,
  reconciledAt,
  evaluatedAt,
  type ExecutionStores,
  withExecutionStores,
  unusedExecutionStores,
  withEmptyCandidateObservations,
  provideJevTestServices,
  makeObserveAutonomousCycleStartup,
  makeMutationAutonomousCycleStartup,
  currentIntradayProtocol,
  currentIntradayRuntime,
  cycle,
  heldPosition,
  reconciliationResult,
  calendarRead,
  decisionBrokerRead,
  provideDecisionServices,
  makeExactReconciliationServices,
  reconciliationProjectionFixture,
  sandboxExecutionProgram,
  executionLifecycleFixture,
  fixtureRecoveryDriver,
  reconciliationResultAt,
  storedIntent,
  prepareStoredExecutionStep,
  withAdmissionTurnover,
} from './observe-composition-harness.test-support'

describe('OBSERVE runtime composition — entry and startup', () => {
  test('derives the autonomous cycle protocol identity from the current strategy provenance', () => {
    const prepared = prepareObserveStartup({
      accountId,
      authorityGenerationHash: generationHash,
      reconciliationIntervalMs: 30_000,
      reconciliationPassTimeoutMs: 30_000,
      strategy: currentIntradayRuntime,
    })

    expect(Result.isSuccess(prepared)).toBe(true)
    if (Result.isSuccess(prepared)) {
      expect(prepared.success.strategyProtocolHash).toBe(
        makeStrategyProtocolHash(currentIntradayRuntime.provenance.strategy),
      )
    }
  })

  test('admits only the source-controlled Jev execution model at autonomous startup', () => {
    const protocol = fixtureProtocol
    const definition = makeJevDefinition(protocol)
    const strategy = {
      definition,
      provenance: {
        ...fixtureRuntime.provenance,
        strategy: {
          name: definition.name,
          behaviorHash: jevBehaviorHash,
          parameterHash: Result.getOrThrow(canonicalHashV1Result(definition.parameters)),
          parameterSchemaVersion: definition.parameters.schemaVersion,
        },
      },
    }

    const prepared = prepareObserveStartup({
      accountId,
      authorityGenerationHash: generationHash,
      reconciliationIntervalMs: 30_000,
      reconciliationPassTimeoutMs: 30_000,
      strategy,
    })

    expect(Result.isSuccess(prepared)).toBe(true)
    if (Result.isSuccess(prepared)) {
      expect(prepared.success.executionModel.schemaVersion).toBe('bayn.execution-model.v6')
      expect(prepared.success.executionPolicy).toMatchObject({
        schemaVersion: 'bayn.autonomous-cycle-execution-policy.v3',
        warmupAfterOpenMs: 0,
        submissionCutoffBeforeCloseMs: 300_000,
      })
    }

    const customDefinition = makeJevDefinition({ ...protocol, maximumHoldingMinutes: 10 })
    const customProtocol = prepareObserveStartup({
      accountId,
      authorityGenerationHash: generationHash,
      reconciliationIntervalMs: 30_000,
      reconciliationPassTimeoutMs: 30_000,
      strategy: {
        definition: customDefinition,
        provenance: {
          ...fixtureRuntime.provenance,
          strategy: {
            name: customDefinition.name,
            behaviorHash: jevBehaviorHash,
            parameterHash: Result.getOrThrow(canonicalHashV1Result(customDefinition.parameters)),
            parameterSchemaVersion: customDefinition.parameters.schemaVersion,
          },
        },
      },
    })
    expect(Result.isFailure(customProtocol)).toBe(true)
    if (Result.isFailure(customProtocol)) {
      expect(customProtocol.failure.message).toBe('Jev autonomous execution requires the source-controlled protocol')
    }
  })

  test('rejects retired momentum runtime identity even with its valid protocol and provenance', () => {
    const protocol = Result.getOrThrow(decodeIntradayMomentumProtocol(defaultIntradayMomentumProtocolDocument))
    const definition = makeIntradayMomentumDefinition(protocol)
    const prepared = prepareObserveStartup({
      accountId,
      authorityGenerationHash: generationHash,
      reconciliationIntervalMs: 30_000,
      reconciliationPassTimeoutMs: 30_000,
      strategy: {
        definition: definition as unknown as typeof fixtureRuntime.definition,
        provenance: {
          ...fixtureRuntime.provenance,
          strategy: {
            name: definition.name,
            behaviorHash: intradayMomentumBehaviorHash,
            parameterHash: Result.getOrThrow(canonicalHashV1Result(protocol)),
            parameterSchemaVersion: protocol.schemaVersion,
          },
        },
      },
    })
    expect(Result.isFailure(prepared)).toBe(true)
    if (Result.isFailure(prepared)) {
      expect(prepared.failure.message).toBe('autonomous execution requires the active Jev strategy')
    }
  })

  test.each([
    'maxOrderNotionalMicros',
    'maxSymbolExposureMicros',
    'maxGrossExposureMicros',
    'maxNetExposureMicros',
  ] as const)('plans an approved Jev entry at the binding %s cap', async (limit) => {
    const baseline = await executionLifecycleFixture()
    const cap = baseline.document.targetPlan.requiredReferenceBuyNotionalMicros
    const bounded = await executionLifecycleFixture((policy) => ({ ...policy, [limit]: cap }))
    expect(bounded.document.dispatchable).toBe(true)
    expect(bounded.risk.evaluation.decision.outcome).toBe(RiskOutcome.Approved)
    expect(BigInt(bounded.intent.quantityAtoms)).toBeGreaterThan(0n)
    expect(BigInt(bounded.intent.quantityAtoms)).toBeLessThanOrEqual(BigInt(baseline.intent.quantityAtoms))
    expect(BigInt(bounded.risk.notionalLimitMicros)).toBeLessThanOrEqual(BigInt(cap))
    if (limit === 'maxOrderNotionalMicros') {
      expect(BigInt(bounded.intent.quantityAtoms)).toBeLessThan(BigInt(baseline.intent.quantityAtoms))
    }
  })

  const buildEntryWithHeadroom = async (
    options: {
      readonly inferenceMs?: number
      readonly refreshMs?: number
      readonly refreshedAgeMs?: number
      readonly initialAgeMs?: number
      readonly pricingAskIncrease?: number
      readonly pricingReadDelayMs?: number
      readonly pricingSnapshotDelayMs?: number
      readonly brokerMaximumAgeMs?: number
      readonly admissionRemainingMs?: number
      readonly retainedInference?: boolean
      readonly cycleCreatedAt?: string
      readonly entryAction?: 'enter' | 'wait'
      readonly postInferenceReconcileMs?: number
      readonly decisionFinalizationHeadroomMs?: number
      readonly transform?: (result: ReconciliationPassResult) => ReconciliationPassResult
      readonly pricingTradeAnchored?: 'wide-long'
    } = {},
  ) => {
    const fixture = await executionLifecycleFixture()
    const policy = {
      ...fixture.policy,
      maxBrokerStateAgeMs: options.brokerMaximumAgeMs ?? fixture.policy.maxBrokerStateAgeMs,
    }
    const events: string[] = []
    const snapshotRequests: IntradaySnapshotRequest[] = []
    let refreshes = 0
    let refreshed: ReconciliationPassResult | undefined
    let reconciliationReads = 0
    let resumedBatches = 0
    let admittedBatches = 0
    let capturedDecisionTrade: StrategyMarketSnapshot['trades'][number] | undefined
    let capturedDecisionBarClose: number | undefined
    const testStartedAt =
      options.admissionRemainingMs === undefined
        ? Date.parse(evaluatedAt)
        : Date.parse(cycle.window.submissionCutoffAt) - options.admissionRemainingMs
    const initial = reconciliationResultAt(utcInstantFromEpochMillis(testStartedAt - (options.initialAgeMs ?? 30_000)))
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        yield* TestClock.setTime(testStartedAt)
        // Work admitted before the full-interval gate may still complete inside a shorter lease.
        // Retain that exact source and plan so expiry races exercise recovery, not new admission.
        const retainedPreparation = options.retainedInference
          ? yield* Effect.gen(function* () {
              const originalQuery = fixture.snapshotRequests[0]
              if (originalQuery === undefined) throw new Error('expected Jev fixture source query')
              const query = yield* Effect.fromResult(
                jevObservationQuery(
                  cycle,
                  fixtureProtocol,
                  originalQuery.calendar,
                  utcInstantFromEpochMillis(testStartedAt),
                  JevPurpose.Entry,
                ),
              )
              events.push('signal')
              snapshotRequests.push({ ...query, archiveWatermarks: [] })
              const snapshot = yield* fixture.input.intradayMarketData.loadSnapshot(query)
              const portfolio = yield* Effect.fromResult(
                decodeJevPortfolio({ purpose: JevPurpose.Entry, brokerState: initial.brokerState }),
              )
              const source = yield* Effect.fromResult(
                makeOwnedJevObservation({
                  cycleId: cycle.identity.cycleId,
                  authorityGenerationHash: generationHash,
                  protocol: fixtureProtocol,
                  portfolio,
                  snapshot,
                }),
              )
              return yield* Effect.fromResult(
                prepareJevTradingSignalBatch(
                  source,
                  utcInstantFromEpochMillis(testStartedAt + fixtureProtocol.inferenceValidityMs),
                  JevBatchPlanVersion.V8,
                ),
              )
            })
          : undefined
        let retainedEvidence: JevBatchEvidence | undefined
        const cache = yield* reconciliationForPreparation(
          initial,
          Effect.gen(function* () {
            refreshes += 1
            events.push('refresh-start')
            const startedAt = yield* Clock.currentTimeMillis
            yield* TestClock.adjust(options.refreshMs ?? 1_000)
            const facts = reconciliationResultAt(utcInstantFromEpochMillis(startedAt - (options.refreshedAgeMs ?? 0)))
            refreshed = options.transform?.(facts) ?? {
              ...facts,
              riskContext: { ...facts.riskContext, dailyTradedNotionalMicros: '1000000' },
            }
            events.push('refresh-committed')
            return refreshed
          }),
          Effect.sync(() => {
            const authority = refreshed?.riskContext.authority ?? initial.riskContext.authority
            if (authority === null) throw new Error('fixture authority missing')
            return authority
          }),
          policy.maxBrokerStateAgeMs,
        )
        const document = yield* buildMutationShadowCycleDecision({
          authorityGenerationHash: generationHash,
          cycle:
            options.admissionRemainingMs === undefined && options.cycleCreatedAt === undefined
              ? cycle
              : {
                  ...cycle,
                  createdAt: options.cycleCreatedAt ?? utcInstantFromEpochMillis(testStartedAt - 1_000),
                  updatedAt: options.cycleCreatedAt ?? utcInstantFromEpochMillis(testStartedAt - 1_000),
                },
          executionModel: fixture.preparation.executionModel,
          policy,
          strategy: fixtureRuntime,
          reconcile: Effect.gen(function* () {
            const facts = yield* cache.read
            reconciliationReads += 1
            if (reconciliationReads > 1 && options.postInferenceReconcileMs !== undefined)
              yield* TestClock.adjust(options.postInferenceReconcileMs)
            return facts
          }),
          ...(options.decisionFinalizationHeadroomMs === undefined
            ? {}
            : { decisionFinalizationHeadroomMs: options.decisionFinalizationHeadroomMs }),
          reconcileForPricing: (minimumRemainingMs) =>
            Effect.gen(function* () {
              const facts = yield* cache.readForPricing(minimumRemainingMs)
              yield* TestClock.adjust(options.pricingReadDelayMs ?? 0)
              return facts
            }),
          intradayMarketData: {
            ...fixture.input.intradayMarketData,
            loadSnapshot: (query) =>
              Effect.gen(function* () {
                events.push(query.purpose === IntradaySnapshotPurpose.EntryPricing ? 'pricing' : 'signal')
                snapshotRequests.push({ ...query, archiveWatermarks: [] })
                const snapshot = yield* fixture.input.intradayMarketData.loadSnapshot(query)
                if (query.purpose === IntradaySnapshotPurpose.EntryPricing)
                  yield* TestClock.adjust(options.pricingSnapshotDelayMs ?? 0)
                if (
                  query.purpose === IntradaySnapshotPurpose.EntryPricing &&
                  options.pricingTradeAnchored === 'wide-long'
                ) {
                  const nvdaQuote = snapshot.quotes.find((quote) => quote.symbol === 'NVDA')
                  const nvdaTrade = snapshot.trades.find((trade) => trade.symbol === 'NVDA') ?? capturedDecisionTrade
                  if (nvdaQuote === undefined || nvdaTrade === undefined)
                    throw new Error('expected NVDA quote and trade in EntryPricing fixture')
                  const basePrice = Math.round((capturedDecisionBarClose ?? nvdaQuote.askPrice) * 100) / 100
                  const halfSpread = Math.max(0.01, Math.round(basePrice * 0.0012 * 100) / 100)
                  const wideBid = Math.round((basePrice - halfSpread) * 100) / 100
                  const wideAsk = Math.round((basePrice + halfSpread) * 100) / 100
                  const freshAt = new Date(Date.parse(query.observedAt) - 1_000).toISOString()
                  return streamingFixtureFromRaw(
                    {
                      bars: [],
                      quotes: snapshot.quotes.map((quote) =>
                        quote.symbol === 'NVDA'
                          ? { ...quote, bidPrice: wideBid, askPrice: wideAsk, eventAt: freshAt, ingestedAt: freshAt }
                          : quote,
                      ),
                      trades: [
                        {
                          ...nvdaTrade,
                          sourceOffset: '9999',
                          price: basePrice,
                          eventAt: freshAt,
                          ingestedAt: freshAt,
                        },
                      ],
                    },
                    query,
                  ).snapshot
                }
                if (
                  query.purpose !== IntradaySnapshotPurpose.EntryPricing &&
                  options.pricingTradeAnchored === 'wide-long'
                ) {
                  capturedDecisionTrade = snapshot.trades.find((trade) => trade.symbol === 'NVDA')
                  const expectedBarMs = Date.parse(query.rangeEndAt) - 60_000
                  capturedDecisionBarClose = snapshot.bars.find(
                    (bar) => bar.symbol === 'NVDA' && Date.parse(bar.eventAt) === expectedBarMs,
                  )?.close
                  const staleAt = new Date(Date.parse(query.observedAt) - 12_000).toISOString()
                  return streamingFixtureFromRaw(
                    {
                      ...snapshot,
                      trades: snapshot.trades.map((trade) =>
                        trade.symbol === 'NVDA' ? { ...trade, eventAt: staleAt, ingestedAt: staleAt } : trade,
                      ),
                    },
                    query,
                  ).snapshot
                }
                if (query.purpose !== IntradaySnapshotPurpose.EntryPricing || options.pricingAskIncrease === undefined)
                  return snapshot
                const increase = options.pricingAskIncrease
                return streamingFixtureFromRaw(
                  {
                    ...snapshot,
                    quotes: snapshot.quotes.map((quote) =>
                      quote.symbol === 'NVDA'
                        ? {
                            ...quote,
                            bidPrice: quote.bidPrice + increase,
                            askPrice: quote.askPrice + increase,
                          }
                        : quote,
                    ),
                  },
                  query,
                ).snapshot
              }),
          },
        }).pipe(
          Effect.provideService(JevBatchStore, {
            pending: () => Effect.succeed([]),
            read: () =>
              retainedEvidence === undefined
                ? Effect.die('entry fixture must not reread a new batch')
                : Effect.succeed(retainedEvidence),
            complete: () => Effect.die('entry fixture uses a committed batch'),
            finish: () => Effect.die('entry fixture uses a committed batch'),
            begin: ({ plan }) =>
              Effect.gen(function* () {
                admittedBatches += 1
                if (retainedPreparation !== undefined) throw new Error('retained inference must not admit a new batch')
                yield* TestClock.adjust(options.inferenceMs ?? 1_000)
                events.push('inference-committed')
                return {
                  plan,
                  dispatches: [],
                  result: nativeJevBatchResult(
                    plan,
                    yield* currentUtcInstant,
                    (symbol) => symbol === 'NVDA' && (options.entryAction ?? 'enter') === 'enter',
                  ),
                }
              }),
          }),
          Effect.provideService(JevInferenceWorkStore, {
            pending: () => Effect.die('composition must not list provider jobs'),
            settleExpired: () => Effect.die('composition must not settle provider jobs'),
            read: () => Effect.die('composition must not read provider jobs'),
            claim: () => Effect.die('composition must not claim provider jobs'),
            resume: () =>
              Effect.gen(function* () {
                if (retainedPreparation === undefined) return null
                resumedBatches += 1
                yield* TestClock.adjust(options.inferenceMs ?? 1_000)
                events.push('inference-committed')
                retainedEvidence = retainJevBatchPreparation(
                  {
                    plan: retainedPreparation.plan,
                    result: nativeJevBatchResult(
                      retainedPreparation.plan,
                      yield* currentUtcInstant,
                      (symbol) => symbol === 'NVDA' && (options.entryAction ?? 'enter') === 'enter',
                    ),
                  },
                  retainedPreparation,
                )
                return {
                  batchId: retainedPreparation.plan.batchId,
                  loadSource: Effect.die('retained preparation must reuse its original source'),
                }
              }),
          }),
        )
        // Intent preparation must reuse the new cut instead of paying for another reconciliation after pricing.
        yield* TestClock.adjust(2_000)
        expect(yield* cache.read).toBe(refreshed ?? initial)
        return document
      }).pipe((program) => provideDecisionServices(program, calendarRead([])), Effect.provide(TestClock.layer())),
    )
    return {
      exit,
      events,
      snapshotRequests,
      refreshes,
      initial,
      refreshed,
      reconciliationReads,
      resumedBatches,
      admittedBatches,
    }
  }

  test('turnover exhausted during inference waits without constructing a zero-sized target plan', async () => {
    const fixture = await executionLifecycleFixture()
    const result = await buildEntryWithHeadroom({
      brokerMaximumAgeMs: 40_000,
      transform: (facts) => withAdmissionTurnover(facts, fixture.policy),
    })
    expect(Exit.isFailure(result.exit)).toBe(true)
    if (Exit.isSuccess(result.exit)) throw new Error('Exhausted turnover must not produce an entry decision')
    expect(Option.getOrThrow(Cause.findErrorOption(result.exit.cause))).toMatchObject({
      _tag: 'ObserveDecisionAwaitingSignal',
      readiness: { reason: DecisionReadinessReason.TurnoverBudgetExhausted },
    })
    expect(result.events).toEqual(['signal', 'inference-committed', 'refresh-start', 'refresh-committed'])
    expect(result.snapshotRequests).toHaveLength(1)
  })

  test('a funded equity entry binds the real higher ask to risk while capping its DAY order', async () => {
    const result = await buildEntryWithHeadroom({ brokerMaximumAgeMs: 40_000, pricingAskIncrease: 0.01 })
    if (Exit.isFailure(result.exit)) throw Cause.squash(result.exit.cause)
    const document = result.exit.value
    const entry = document.strategyDecision
    if (entry?.schemaVersion !== 'bayn.jev-entry-target.v7') throw new Error('expected funded Jev entry')
    const plan = entry.exitPolicy.plans['NVDA']
    const risk = document.deltaRisk[0]
    if (
      plan === undefined ||
      plan.levels.schemaVersion !== 'bayn.jev-strategy-exit-plan.v4' ||
      risk?.facts === undefined
    )
      throw new Error('expected complete long risk binding')
    expect(risk.evaluation.decision.outcome).toBe(RiskOutcome.Approved)
    expect(risk.limitPriceMicros).toBe(plan.levels.maximumEntryPriceMicros)
    expect(risk.facts.state.expectedExecutionPriceMicros).toBe(plan.levels.maximumEntryPriceMicros)
    expect(BigInt(risk.facts.state.referencePriceMicros)).toBeGreaterThan(BigInt(risk.limitPriceMicros))
    expect(document.entryLimitSlippageBps).toBe(5)
    expect(risk.facts.state.entryQuote?.maximumAgeMs).toBe(10_000)
    expect(Result.isSuccess(decodeExecutionDecisionDocument(document))).toBe(true)
  })

  test('wide-spread trade-anchored entry uses fresh EntryPricing trade and avoids double slippage', async () => {
    const result = await buildEntryWithHeadroom({
      brokerMaximumAgeMs: 40_000,
      pricingTradeAnchored: 'wide-long',
    })
    if (Exit.isFailure(result.exit)) throw Cause.squash(result.exit.cause)
    const document = result.exit.value
    const entry = document.strategyDecision
    if (entry?.schemaVersion !== 'bayn.jev-entry-target.v7') throw new Error('expected funded Jev entry')
    const plan = entry.exitPolicy.plans['NVDA']
    const risk = document.deltaRisk[0]
    if (
      plan === undefined ||
      plan.levels.schemaVersion !== 'bayn.jev-strategy-exit-plan.v4' ||
      risk?.facts === undefined
    )
      throw new Error('expected complete long risk binding')
    // Must use entryLimitSlippageBps = 0 so deriveExecutionIntentPricing does NOT apply a second +5 bps
    // on top of evaluateTradeAnchoredEntryPrice's anchored limit price.
    expect(document.entryLimitSlippageBps).toBe(0)
    expect(risk.evaluation.decision.outcome).toBe(RiskOutcome.Approved)
    expect(BigInt(risk.limitPriceMicros)).toBeLessThanOrEqual(BigInt(plan.levels.maximumEntryPriceMicros))
    expect(BigInt(risk.limitPriceMicros)).toBe(BigInt(risk.facts.state.expectedExecutionPriceMicros))
    expect(BigInt(risk.limitPriceMicros)).toBe(BigInt(risk.facts.state.referencePriceMicros))
    expect(document.executionMarketDataRows?.trades.length ?? 0).toBeGreaterThan(0)
    expect(Result.isSuccess(decodeExecutionDecisionDocument(document))).toBe(true)
  })

  test('Jev pricing follows committed refresh and uses current risk with immutable model evidence', async () => {
    const result = await buildEntryWithHeadroom({ brokerMaximumAgeMs: 40_000 })
    if (Exit.isFailure(result.exit)) throw Cause.squash(result.exit.cause)
    const document = result.exit.value
    expect(result.events).toEqual(['signal', 'inference-committed', 'refresh-start', 'refresh-committed', 'pricing'])
    expect(result.refreshes).toBe(1)
    expect(result.snapshotRequests[1]?.observedAt).toBe('2026-09-04T16:45:04.000Z')
    expect(document.strategyDecision?.schemaVersion).toBe('bayn.jev-entry-target.v7')
    if (document.strategyDecision?.schemaVersion !== 'bayn.jev-entry-target.v7') throw new Error('expected Jev entry')
    expect(
      Result.getOrThrow(canonicalHashV1Result(document.strategyDecision.evidence.observation.portfolio.brokerState)),
    ).toBe(Result.getOrThrow(canonicalHashV1Result(result.initial.brokerState)))
    expect(document.deltaRisk[0]?.facts?.state.account).toEqual(result.refreshed?.brokerState.account)
    expect(document.deltaRisk[0]?.facts?.state.dailyTradedNotionalMicros).toBe('1000000')
    expect(document.deltaRisk[0]?.facts?.state.entryQuote).toEqual({
      eventAt: '2026-09-04T16:45:03.000Z',
      maximumAgeMs: 10_000,
    })
    expect(document.deltaRisk[0]?.evaluation.decision.expiresAt).toBe('2026-09-04T16:45:13.000Z')
  })

  test.each([2_000, 3_000])(
    'Jev abstention completing after %ims cannot construct a decision at or past its original admission cutoff',
    async (inferenceMs) => {
      const result = await buildEntryWithHeadroom({
        entryAction: 'wait',
        initialAgeMs: 0,
        admissionRemainingMs: 2_000,
        retainedInference: true,
        inferenceMs,
      })
      expect(Exit.isFailure(result.exit)).toBe(true)
      if (Exit.isSuccess(result.exit)) throw new Error('expired admission must not produce a decision')
      expect(Option.getOrThrow(Cause.findErrorOption(result.exit.cause))).toMatchObject({
        _tag: 'ObserveDecisionAwaitingSignal',
      })
      expect(result.events).not.toContain('pricing')
      expect(result.events).toContain('inference-committed')
      expect(result.resumedBatches).toBe(1)
      expect(result.admittedBatches).toBe(0)
      expect(result.refreshes).toBe(0)
    },
  )

  test.each([5_000, 10_000])(
    'Jev equity abstention uses the unused entry lease with %ims of finalization headroom',
    async (decisionFinalizationHeadroomMs) => {
      const result = await buildEntryWithHeadroom({
        entryAction: 'wait',
        initialAgeMs: 0,
        cycleCreatedAt: utcInstantFromEpochMillis(Date.parse(evaluatedAt) - 50_000),
        inferenceMs: 1_000,
        decisionFinalizationHeadroomMs,
      })
      if (decisionFinalizationHeadroomMs === 5_000) {
        expect(Exit.isFailure(result.exit)).toBe(true)
        if (Exit.isSuccess(result.exit)) throw new Error('entry lease still permits another observation')
        expect(Option.getOrThrow(Cause.findErrorOption(result.exit.cause))).toMatchObject({
          _tag: 'ObserveDecisionAwaitingSignal',
          readiness: { reason: DecisionReadinessReason.NoEligibleCandidate },
        })
      } else {
        if (Exit.isFailure(result.exit)) throw Cause.squash(result.exit.cause)
        expect(result.exit.value.targetPlan.status).toBe(TargetPlanStatus.NoTrade)
        expect(result.exit.value.orderedIntentIds).toEqual([])
        expect(result.reconciliationReads).toBe(2)
      }
      expect(result.events).not.toContain('pricing')
      expect(result.refreshes).toBe(0)
    },
  )

  test.each([4_000, 4_001])(
    'Jev abstention reconciliation lasting %ims cannot outlive the admission with still-current inference',
    async (postInferenceReconcileMs) => {
      const result = await buildEntryWithHeadroom({
        entryAction: 'wait',
        initialAgeMs: 0,
        admissionRemainingMs: 5_000,
        retainedInference: true,
        inferenceMs: 1_000,
        decisionFinalizationHeadroomMs: 5_000,
        postInferenceReconcileMs,
      })
      expect(Exit.isFailure(result.exit)).toBe(true)
      if (Exit.isSuccess(result.exit)) throw new Error('expired admission must not produce a decision')
      expect(Option.getOrThrow(Cause.findErrorOption(result.exit.cause))).toMatchObject({
        _tag: 'ObserveDecisionAwaitingSignal',
        readiness: { reason: DecisionReadinessReason.InferenceUnavailable },
      })
      expect(result.reconciliationReads).toBe(2)
      expect(result.resumedBatches).toBe(1)
      expect(result.admittedBatches).toBe(0)
      expect(result.events).not.toContain('pricing')
    },
  )

  test.each([22_000, 27_000, 35_000])(
    'Jev binds timely inference with broker-valid facts %ims old without a slow reconciliation refresh',
    async (initialAgeMs) => {
      const result = await buildEntryWithHeadroom({
        initialAgeMs,
        inferenceMs: 3_000,
        refreshMs: 9_642,
        brokerMaximumAgeMs: 300_000,
      })
      if (Exit.isFailure(result.exit)) throw Cause.squash(result.exit.cause)
      expect(result.events).toEqual(['signal', 'inference-committed', 'pricing'])
      expect(result.refreshes).toBe(0)
      const decision = result.exit.value.strategyDecision
      if (decision?.schemaVersion !== 'bayn.jev-entry-target.v7') throw new Error('expected Jev entry')
      expect(decision.selectedSymbols).toEqual(['NVDA'])
      expect(result.exit.value.deltaRisk[0]?.facts?.state.account).toEqual(result.initial.brokerState.account)
    },
  )

  test('Jev abstention does not refresh broker-valid facts after the reconciliation cadence expires', async () => {
    const result = await buildEntryWithHeadroom({
      entryAction: 'wait',
      initialAgeMs: 35_000,
      inferenceMs: 3_000,
      refreshMs: 9_642,
      brokerMaximumAgeMs: 300_000,
      decisionFinalizationHeadroomMs: 60_000,
    })
    if (Exit.isFailure(result.exit)) throw Cause.squash(result.exit.cause)
    expect(result.exit.value.targetPlan.status).toBe(TargetPlanStatus.NoTrade)
    expect(result.exit.value.orderedIntentIds).toEqual([])
    expect(result.events).toEqual(['signal', 'inference-committed'])
    expect(result.refreshes).toBe(0)
  })

  test.each([
    {
      name: 'refresh exhausts the existing model deadline',
      inferenceMs: 7_000,
      refreshMs: 3_000,
      brokerMaximumAgeMs: 40_000,
      readiness: DecisionReadinessReason.InferenceExpired,
    },
    {
      name: 'refresh passes the existing model deadline',
      inferenceMs: 7_000,
      refreshMs: 3_001,
      brokerMaximumAgeMs: 40_000,
      readiness: DecisionReadinessReason.InferenceExpired,
    },
    {
      name: 'refresh exhausts the original admission with still-current inference',
      inferenceMs: 1_000,
      refreshMs: 4_000,
      admissionRemainingMs: 5_000,
      retainedInference: true,
      brokerMaximumAgeMs: 40_000,
      readiness: DecisionReadinessReason.InferenceUnavailable,
    },
    {
      name: 'refresh exhausts both source and admission deadlines',
      inferenceMs: 7_000,
      refreshMs: 3_000,
      admissionRemainingMs: 10_000,
      brokerMaximumAgeMs: 40_000,
      readiness: DecisionReadinessReason.InferenceUnavailable,
    },
    {
      name: 'refresh exhausts both source and broker-risk headroom',
      inferenceMs: 7_000,
      refreshMs: 1_000,
      refreshedAgeMs: 18_999,
      pricingReadDelayMs: 2_000,
      brokerMaximumAgeMs: 30_000,
      readiness: DecisionReadinessReason.InferenceUnavailable,
    },
    {
      name: 'refresh commit consumes the remaining broker-risk headroom',
      refreshedAgeMs: 19_000,
      refreshMs: 1_000,
      brokerMaximumAgeMs: 30_000,
      readiness: DecisionReadinessReason.InferenceUnavailable,
    },
  ])('Jev waits before selecting a quote when $name', async (options) => {
    const result = await buildEntryWithHeadroom(options)
    expect(Exit.isFailure(result.exit)).toBe(true)
    if (Exit.isSuccess(result.exit)) throw new Error('expired evidence must not produce a bindable decision')
    expect(Option.getOrThrow(Cause.findErrorOption(result.exit.cause))).toMatchObject({
      _tag: 'ObserveDecisionAwaitingSignal',
      readiness: { reason: options.readiness },
    })
    expect(result.refreshes).toBe(1)
    expect(result.snapshotRequests).toHaveLength(1)
    expect(result.events).not.toContain('pricing')
    if ('retainedInference' in options) {
      expect(result.resumedBatches).toBe(1)
      expect(result.admittedBatches).toBe(0)
    }
  })

  test.each([
    {
      name: 'source expiry',
      pricingSnapshotDelayMs: 9_000,
      readiness: DecisionReadinessReason.InferenceExpired,
    },
    {
      name: 'past source expiry',
      pricingSnapshotDelayMs: 9_001,
      readiness: DecisionReadinessReason.InferenceExpired,
    },
    {
      name: 'admission expiry with still-current inference',
      pricingSnapshotDelayMs: 4_000,
      admissionRemainingMs: 5_000,
      retainedInference: true,
      readiness: DecisionReadinessReason.InferenceUnavailable,
    },
    {
      name: 'source and admission expiry',
      pricingSnapshotDelayMs: 9_000,
      admissionRemainingMs: 10_000,
      readiness: DecisionReadinessReason.InferenceUnavailable,
    },
  ])('Jev preserves the retry classification after pricing reaches $name', async (options) => {
    const result = await buildEntryWithHeadroom({
      ...options,
      initialAgeMs: 0,
      inferenceMs: 1_000,
      brokerMaximumAgeMs: 300_000,
    })
    expect(Exit.isFailure(result.exit)).toBe(true)
    if (Exit.isSuccess(result.exit)) throw new Error('expired evidence must not produce a bindable decision')
    expect(Option.getOrThrow(Cause.findErrorOption(result.exit.cause))).toMatchObject({
      _tag: 'ObserveDecisionAwaitingSignal',
      readiness: { reason: options.readiness },
    })
    expect(result.refreshes).toBe(0)
    expect(result.snapshotRequests).toHaveLength(2)
    expect(result.events).toEqual(['signal', 'inference-committed', 'pricing'])
    if ('retainedInference' in options) {
      expect(result.resumedBatches).toBe(1)
      expect(result.admittedBatches).toBe(0)
    }
  })

  test('Jev retains broker backoff when source expiry and broker headroom coincide after pricing', async () => {
    const result = await buildEntryWithHeadroom({
      initialAgeMs: 10_000,
      inferenceMs: 1_000,
      pricingSnapshotDelayMs: 9_000,
      brokerMaximumAgeMs: 30_000,
    })
    expect(Exit.isFailure(result.exit)).toBe(true)
    if (Exit.isSuccess(result.exit)) throw new Error('expired evidence must not produce a bindable decision')
    expect(Option.getOrThrow(Cause.findErrorOption(result.exit.cause))).toMatchObject({
      _tag: 'ObserveDecisionAwaitingSignal',
      readiness: { reason: DecisionReadinessReason.InferenceUnavailable },
    })
    expect(result.refreshes).toBe(0)
    expect(result.events).toEqual(['signal', 'inference-committed', 'pricing'])
  })

  test('Jev rechecks cached headroom at the pricing clock before selecting a quote', async () => {
    const result = await buildEntryWithHeadroom({
      initialAgeMs: 19_999,
      inferenceMs: 0,
      pricingReadDelayMs: 1,
      brokerMaximumAgeMs: 30_000,
    })
    expect(Exit.isFailure(result.exit)).toBe(true)
    if (Exit.isSuccess(result.exit)) throw new Error('exhausted cached headroom must not produce a bindable decision')
    expect(Option.getOrThrow(Cause.findErrorOption(result.exit.cause))).toMatchObject({
      _tag: 'ObserveDecisionAwaitingSignal',
      readiness: { reason: DecisionReadinessReason.InferenceUnavailable },
    })
    expect(result.refreshes).toBe(0)
    expect(result.events).not.toContain('pricing')
  })

  test.each(['holding', 'unknown-mutation', 'generation'] as const)(
    'Jev rejects refreshed %s facts before selecting a quote',
    async (change) => {
      const result = await buildEntryWithHeadroom({
        brokerMaximumAgeMs: 40_000,
        transform: (facts) => {
          if (change === 'holding')
            return reconciliationResultAt(facts.brokerState.account.observedAt, 0, 0, [
              heldPosition({
                costBasisMicros: '10000000',
                averageEntryPriceMicros: '10000000',
                marketPriceMicros: '10000000',
                marketValueMicros: '10000000',
                observedAt: facts.brokerState.account.observedAt,
              }),
            ])
          if (change === 'unknown-mutation')
            return { ...facts, riskContext: { ...facts.riskContext, unknownMutationCount: 1 } }
          const authority = facts.riskContext.authority
          if (authority === null) throw new Error('fixture requires authority')
          return {
            ...facts,
            riskContext: { ...facts.riskContext, authority: { ...authority, generationHash: 'f'.repeat(64) } },
          }
        },
      })
      expect(Exit.isFailure(result.exit)).toBe(true)
      if (Exit.isSuccess(result.exit)) throw new Error('changed portfolio must not produce a bindable decision')
      expect(Option.getOrThrow(Cause.findErrorOption(result.exit.cause))).toMatchObject({
        _tag: change === 'generation' ? 'ObserveDecisionCompositionFailure' : 'OperationalError',
      })
      expect(result.events).not.toContain('pricing')
    },
  )

  test.each([1, 1_000, 3_000, 30_000])(
    'the recovery driver prices an entry with a %sms reconciliation cadence',
    async (cadenceMs) => {
      const fixture = await executionLifecycleFixture()
      const services = makeExactReconciliationServices(Authority.Execution)
      const input = { ...fixture.input, reconciliationIntervalMs: cadenceMs, reconciliationPassTimeoutMs: cadenceMs }
      const builder = mutationDecisionBuilder(
        input,
        fixture.preparation,
        fixture.policy,
        buildMutationShadowCycleDecision,
      )
      let document: CycleDecisionDocument | undefined
      let pricingReads = 0
      let reconciliationWrites = 0
      const executionStore = {
        ...services.executionStore,
        reconcile: (accountId, snapshot) =>
          services.executionStore.reconcile(accountId, snapshot).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                reconciliationWrites += 1
              }),
            ),
          ),
      } satisfies ReconciliationStoreShape & AuthorityGenerationStoreShape
      const cycleStore: CycleStoreShape = cycleStoreFixture({
        readOldestUnfinished: () => Effect.succeed(Option.some(cycle)),
      })
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(evaluatedAt))
          const driver = yield* fixtureRecoveryDriver(
            fixture,
            (currentCycle, reconcile, reconcileForPricing) =>
              Effect.gen(function* () {
                if (reconcileForPricing === undefined) return yield* Effect.die('driver omitted pricing reconciliation')
                if (document === undefined)
                  document = yield* builder(currentCycle, reconcile, (minimumRemainingMs) =>
                    Effect.gen(function* () {
                      pricingReads += 1
                      expect(minimumRemainingMs).toBe(fixtureProtocol.maximumQuoteAgeMs)
                      return yield* reconcileForPricing(minimumRemainingMs)
                    }),
                  )
                else
                  yield* reconcile.pipe(
                    Effect.mapError(
                      (cause) => new CycleDecisionBuildError({ failure: 'operational', message: cause.message, cause }),
                    ),
                  )
                // Stop at the tested preparation boundary; no durable decision or broker mutation belongs in this test.
                return yield* new CycleDecisionBuildError({
                  failure: 'not-ready',
                  message: 'prepared entry verified',
                  readiness: {
                    reason: DecisionReadinessReason.SignalWindowObserved,
                    message: 'Awaiting the next source window',
                    availableAt: new Date(Date.parse(evaluatedAt) + 7_000).toISOString(),
                  },
                })
              }),
            { input, capability: { _tag: 'Mutation', executionProgram: input.executionProgram } },
          )
          const first = yield* driver.advance
          if (cadenceMs === 30_000) {
            expect(reconciliationWrites).toBe(1)
            for (let second = 1; second <= 5; second++) {
              yield* TestClock.adjust(1_000)
              const retry = yield* driver.advance
              expect(retry.observation.result).toBe('SUCCESS')
              expect(reconciliationWrites).toBe(1)
            }
            yield* TestClock.adjust(25_000)
            yield* driver.advance
            expect(reconciliationWrites).toBe(2)
          }
          return first
        }).pipe(
          Effect.provideService(
            BrokerRead,
            reconciliationProjectionFixture({ ...services.brokerRead, marketCalendar: calendarRead([]) }),
          ),
          Effect.provideService(CycleStore, cycleStore),
          withExecutionStores(executionStore),
          withFixtureIntentStore(noProtection),
          withFixtureMutationStore({
            latest: () => Effect.as(Effect.void, undefined),
          }),
          Effect.provideService(WriterFence, services.writerFence),
          withEmptyCandidateObservations,
          provideJevTestServices,
          Effect.provide(TestClock.layer()),
        ),
      )
      expect(result.observation.result).toBe('SUCCESS')
      expect(document?.dispatchable).toBe(true)
      expect(document?.targetPlan.status).toBe(TargetPlanStatus.Planned)
      expect(pricingReads).toBe(1)
      if (cadenceMs === 30_000) {
        expect(result.nextDelayMs).toBe(7_000)
        expect(result.nextWakeAt).toBe(new Date(Date.parse(evaluatedAt) + 7_000).toISOString())
      }
    },
  )

  test('binds a native Jev entry to its full signal batch and independent execution pricing', async () => {
    const fixture = await executionLifecycleFixture()
    expect(fixture.snapshotRequests).toHaveLength(2)
    expect(fixture.snapshotRequests[0]).toMatchObject({
      symbols: [...equityMarketProfile.candidateSymbols, 'SPY'].sort(),
    })
    expect(fixture.snapshotRequests[1]).toMatchObject({
      symbols: ['NVDA'],
      purpose: IntradaySnapshotPurpose.EntryPricing,
    })
    expect(fixture.document).toMatchObject({
      mode: 'PAPER',
      dispatchable: true,
      bindings: {
        strategyName: 'jev',
        accountId,
        cycleId: cycle.identity.cycleId,
        decisionMarketData: { symbols: [...equityMarketProfile.candidateSymbols, 'SPY'].sort() },
        executionMarketData: { symbols: ['NVDA'], purpose: IntradaySnapshotPurpose.EntryPricing },
      },
      strategyDecision: { schemaVersion: 'bayn.jev-entry-target.v7', selectedSymbols: ['NVDA'] },
      targetPlan: { status: TargetPlanStatus.Planned },
    })
    expect(fixture.document.orderedIntentIds).toHaveLength(1)
    expect(fixture.intents[0]).toMatchObject({
      symbol: 'NVDA',
      side: OrderSide.Buy,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
    })
    expect(fixture.risk.evaluation.decision.outcome).toBe(RiskOutcome.Approved)
    const { contentHash: _hash, ...material } = fixture.document
    const forged = makeExecutionDecisionDocument({
      ...material,
      deltaRisk: material.deltaRisk.map((risk) => ({
        ...risk,
        ...(risk.facts === undefined
          ? {}
          : {
              facts: {
                ...risk.facts,
                state: { ...risk.facts.state, closeOnly: true, closeOnlyExpiresAt: material.expiresAt },
              },
            }),
      })),
    })
    expect(Result.isFailure(forged)).toBe(true)
  })

  test.each(['AMD', 'TSLA'])('rejects a fresh Jev entry while a reconciled %s holding exists', async (symbol) => {
    const fixture = await executionLifecycleFixture()
    const position: Position = heldPosition({
      costBasisMicros: '10000000',
      symbol,
      averageEntryPriceMicros: '10000000',
      marketPriceMicros: '10000000',
      marketValueMicros: '10000000',
      observedAt: evaluatedAt,
    })
    let snapshotLoads = 0
    const exit = await Effect.runPromiseExit(
      atTestTime(Date.parse(evaluatedAt), () =>
        buildMutationShadowCycleDecision({
          authorityGenerationHash: generationHash,
          cycle,
          executionModel: fixture.preparation.executionModel,
          policy: fixture.policy,
          strategy: fixtureRuntime,
          reconcile: Effect.succeed(reconciliationResultAt(evaluatedAt, 0, 0, [position])),
          intradayMarketData: {
            ...fixture.input.intradayMarketData,
            loadSnapshot: () =>
              Effect.sync(() => {
                snapshotLoads += 1
              }).pipe(Effect.andThen(Effect.die('Occupied account must not start an entry observation'))),
          },
        }),
      ).pipe((program) => provideDecisionServices(program, calendarRead([])), Effect.provide(TestClock.layer())),
    )
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain('entry requires a reconciled flat account')
    expect(snapshotLoads).toBe(0)
  })

  test('binds a native session close to its exact liquidation minute and execution session', async () => {
    const fixture = await executionLifecycleFixture()
    const observedAt = utcInstantFromEpochMillis(Date.parse(fixture.boundCycle.window.submissionCutoffAt) + 1000)
    const position: Position = heldPosition({
      costBasisMicros: '10000000',
      symbol: fixture.intent.symbol,
      averageEntryPriceMicros: '10000000',
      marketPriceMicros: '10000000',
      marketValueMicros: '10000000',
      observedAt,
    })
    const close = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(observedAt))
        return (yield* prepareClosingExecutionCycleDecision({
          input: fixture.input,
          preparation: fixture.preparation,
          policy: fixture.policy,
          cycle: fixture.boundCycle,
          entryDocument: fixture.document,
          reconcile: Effect.succeed(reconciliationResultAt(observedAt, 0, 0, [position])),
          closeExpiresAt: fixture.boundCycle.window.executionCloseAt,
        })).document
      }).pipe(
        Effect.provideService(BrokerRead, decisionBrokerRead(calendarRead([]))),
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(close.dispatchable).toBe(true)
    expect(close.bindings.executionMarketData).toMatchObject({
      schemaVersion: 'bayn.execution-market-data-binding.v3',
      purpose: IntradaySnapshotPurpose.Liquidation,
      rangeStartAt: '2026-09-04T20:24:00.000Z',
      rangeEndAt: '2026-09-04T20:25:00.000Z',
      observedAt,
    })
    const { contentHash: _hash, ...material } = close
    const { executionSession: _session, ...withoutSession } = material
    for (const altered of [
      { ...material, createdAt: utcInstantFromEpochMillis(Date.parse(observedAt) + 1000) },
      { ...material, createdAt: utcInstantFromEpochMillis(Date.parse(observedAt) + 60_000) },
      withoutSession,
    ]) {
      expect(
        Result.isFailure(
          decodeExecutionDecisionDocument({
            ...altered,
            contentHash: Result.getOrThrow(canonicalHashV1Result(altered)),
          }),
        ),
      ).toBe(true)
    }
  })

  test.each([undefined, '2026-09-04T16:44:00.000Z'])(
    'missing native inputs retain the earlier observed window (%s) without inference',
    async (previousWindowEndAt) => {
      const policy = await Effect.runPromise(Effect.fromResult(strategyExecutionRiskPolicy(accountId, fixtureRuntime)))
      let inferenceBatches = 0
      const result = await Effect.runPromise(
        atTestTime(Date.parse(evaluatedAt), () =>
          buildMutationShadowCycleDecision({
            authorityGenerationHash: generationHash,
            cycle,
            executionModel: fixtureProtocol.executionModel,
            policy,
            strategy: fixtureRuntime,
            reconcile: Effect.succeed(reconciliationResultAt(evaluatedAt)),
            intradayMarketData: {
              check: Effect.void,
              verifyReference: fixtureStreamingReference,
              loadSnapshot: (query) =>
                Effect.suspend(() => {
                  const raw = makeIntradayMomentumTestSnapshot(
                    fixtureProtocol,
                    { ...query, archiveWatermarks: [] },
                    {},
                    10,
                  )
                  const { cut } = streamingFixtureFromRaw(raw, query)
                  return Effect.fromResult(
                    constructStreamingSnapshot(
                      {
                        ...cut,
                        projection: {
                          ...cut.projection,
                          quoteHistory: new Map(
                            [...cut.projection.quoteHistory].filter(([symbol]) => symbol === 'SPY'),
                          ),
                          tradeHistory: new Map(
                            [...cut.projection.tradeHistory].filter(([symbol]) => symbol === 'SPY'),
                          ),
                        },
                      },
                      query,
                    ),
                  ).pipe(
                    Effect.mapError((cause) =>
                      operationalError({
                        component: 'market-data',
                        operation: 'snapshot',
                        message: 'Streaming snapshot is unavailable',
                        cause,
                      }),
                    ),
                  )
                }),
            },
          }).pipe(Effect.result),
        ).pipe(
          (program) =>
            provideDecisionServices(
              program.pipe(
                Effect.provideService(CandidateObservationStore, {
                  latestJevWindowEnd: (input) => {
                    expect(input).toEqual({ cycleId: cycle.identity.cycleId, purpose: JevPurpose.Entry })
                    return Effect.succeed(Option.fromUndefinedOr(previousWindowEndAt))
                  },
                  record: () => Effect.die('Missing data cannot create an observation'),
                }),
                Effect.provideService(JevBatchStore, {
                  read: () => Effect.die('no batch should be read'),
                  pending: () => Effect.succeed([]),
                  begin: () =>
                    Effect.sync(() => {
                      inferenceBatches += 1
                    }).pipe(Effect.andThen(Effect.die('excluded batch must not infer'))),
                  complete: () => Effect.die('no batch should be finished'),
                  finish: () => Effect.die('no batch should be finished'),
                }),
              ),
              calendarRead([]),
            ),
          Effect.provide(TestClock.layer()),
        ),
      )
      expect(Result.isFailure(result)).toBe(true)
      if (Result.isFailure(result)) {
        expect(result.failure._tag).toBe('ObserveDecisionAwaitingSignal')
        if (result.failure._tag === 'ObserveDecisionAwaitingSignal') {
          expect(result.failure.readiness?.reason).toBe(DecisionReadinessReason.SnapshotUnavailable)
          expect(result.failure.readiness?.snapshotQuery?.previousWindowEndAt).toBe(previousWindowEndAt)
        }
      }
      expect(inferenceBatches).toBe(0)
    },
  )

  test('a previously observed Jev entry window reports when fresh evidence becomes eligible', async () => {
    const fixture = await executionLifecycleFixture()
    const result = await Effect.runPromise(
      atTestTime(Date.parse(evaluatedAt), () =>
        buildMutationShadowCycleDecision({
          authorityGenerationHash: generationHash,
          cycle,
          executionModel: fixture.preparation.executionModel,
          policy: fixture.policy,
          strategy: fixtureRuntime,
          reconcile: Effect.succeed(reconciliationResultAt(evaluatedAt)),
          intradayMarketData: fixture.input.intradayMarketData,
        }).pipe(Effect.result),
      ).pipe(
        Effect.provideService(CandidateObservationStore, {
          latestJevWindowEnd: () => Effect.succeed(Option.some('2026-09-04T16:45:00.000Z')),
          record: () => Effect.die('Same-window retry must not record a new observation'),
        }),
        (program) => provideDecisionServices(program, calendarRead([])),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result))
      expect(result.failure).toMatchObject({
        _tag: 'ObserveDecisionAwaitingSignal',
        readiness: { reason: DecisionReadinessReason.SignalWindowObserved, availableAt: '2026-09-04T16:46:02.000Z' },
      })
  })

  test('decodes a versioned quote-bound LIMIT/IOC policy for intraday execution', async () => {
    const policy = await Effect.runPromise(
      Effect.fromResult(makeExecutionRiskPolicy(accountId, [...fixtureProtocol.universe].reverse())),
    )

    expect(policy).toMatchObject({
      schemaVersion: 'bayn.execution-risk-policy.v4',
      accountId,
      allowedSymbols: fixtureProtocol.universe,
      allowedOrderTypes: [OrderType.Limit, OrderType.StopLimit],
      allowedTimeInForce: [TimeInForce.Day, TimeInForce.GoodUntilCanceled, TimeInForce.ImmediateOrCancel],
    })
  })

  test('keeps startup and one externally driven pass explicit at separate composition boundaries', async () => {
    const unused = Effect.die(new Error('missing-publication loop must not use this capability'))
    const authority = reconciliationResult().riskContext.authority
    if (authority === null) return expect.unreachable('fixture authority is required')
    const executionStore: ExecutionStores = {
      ...unusedExecutionStores,
      ensureAuthorityGeneration: () => Effect.succeed(authority),
      readAuthorityState: Effect.succeed(authority),
      retainCashReporting: () => Effect.void,
    }
    const cycleStore: CycleStoreShape = cycleStoreFixture({
      readOldestUnfinished: () => Effect.succeed(Option.none()),
    })
    const brokerRead: BrokerReadShape = {
      account: unused,
      accountConfiguration: unused,
      assetBySymbol: unusedAssetBySymbol,
      positions: unused,
      orders: () => unused,
      orderById: () => unused,
      orderByClientId: () => unused,
      feeActivities: () => unused,
      fillActivities: () => unused,
      marketCalendar: () => unused,
    }
    const writerFence: WriterFenceService = {
      check: unused,
      transaction: (effect) => effect,
    }
    const capturedDriver = Effect.runSync(Deferred.make<RecoveryFirstCycleDriver>())
    const startup = makeObserveAutonomousCycleStartup(
      {
        accountId,
        brokerEnvironment: BrokerEnvironment.Sandbox,
        authorityGenerationHash: generationHash,
        reconciliationIntervalMs: 30_000,
        reconciliationPassTimeoutMs: 30_000,
        strategy: currentIntradayRuntime,
      },
      (driver) => Deferred.succeed(capturedDriver, driver).pipe(Effect.andThen(Effect.never)),
    )

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const acquireLoop = startup({
            cycleBindingId: 'c'.repeat(64),
            recordPass: () => Effect.die('driver publication must not execute a cycle pass'),
          })
          const loop = yield* acquireLoop.pipe(Effect.provideService(AuthorityGenerationStore, executionStore))
          const fiber = yield* loop.pipe(
            Effect.provideService(BrokerRead, brokerRead),
            Effect.provideService(CycleStore, cycleStore),
            withExecutionStores(executionStore),
            withFixtureIntentStore(),
            withFixtureMutationStore(),
            Effect.provideService(WriterFence, writerFence),
            withEmptyCandidateObservations,
            provideJevTestServices,
            Effect.forkScoped,
          )
          const driver = yield* Deferred.await(capturedDriver).pipe(Effect.timeout('1 second'))
          expect(driver.nextDelayMs).toBe(30_000)
          yield* Fiber.interrupt(fiber)
        }),
      ),
    )
  })

  test('bounds the complete writer-fenced reconciliation pass and interrupts stalled persistence', async () => {
    const signalSessionDate: IsoDate = '2026-09-02'
    const calendarMaterial = withProviderSessions({
      schemaVersion: 'bayn.alpaca-market-calendar-observation.v2' as const,
      source: 'alpaca-v2-calendar' as const,
      requestedRange: { start: signalSessionDate, end: '2026-10-02' },
      timeZone: 'UTC' as const,
      sessions: [
        {
          date: signalSessionDate,
          openAt: '2026-09-02T13:30:00.000Z',
          closeAt: '2026-09-02T20:00:00.000Z',
        },
        {
          date: signalDate,
          openAt: '2026-09-03T13:30:00.000Z',
          closeAt: '2026-09-03T20:00:00.000Z',
        },
      ],
    })
    const ordinaryCalendar: MarketCalendarObservation = {
      ...calendarMaterial,
      normalizedResponseHash: Result.getOrThrow(canonicalHashV1Result(calendarMaterial)),
    }
    const exact = makeExactReconciliationServices()
    const brokerRead: BrokerReadShape = {
      ...exact.brokerRead,
      accountConfiguration: Effect.die(new Error('bounded reconciliation used account configuration')),
      marketCalendar: (query) => {
        expect(query).toEqual(calendarMaterial.requestedRange)
        return Effect.succeed({
          value: ordinaryCalendar,
          evidence: {
            requestId: 'bounded-pass-calendar',
            status: 200,
            contentHash: 'f'.repeat(64),
            observedAt: reconciledAt,
          },
        })
      },
    }
    const cycleStore = cycleStoreFixture({
      readAuthoritySlot: () => Effect.succeed(Option.none()),
      readOldestUnfinished: () => Effect.succeed(Option.none()),
    })
    let authorityRestrictions = 0
    let fencedTransactions = 0

    const observation = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(reconciledAt))
          const persistenceStarted = yield* Deferred.make<void>()
          const persistenceInterrupted = yield* Deferred.make<void>()
          const pass =
            yield* Deferred.make<
              Parameters<Parameters<ReturnType<typeof makeObserveAutonomousCycleStartup>>[0]['recordPass']>[0]
            >()
          const transaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
            Effect.sync(() => {
              fencedTransactions += 1
            }).pipe(Effect.andThen(effect))
          const executionStore = {
            ...exact.executionStore,
            reconcile: (_, snapshot) =>
              transaction(
                snapshot.pipe(
                  Effect.andThen(Deferred.succeed(persistenceStarted, undefined)),
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() => Deferred.succeed(persistenceInterrupted, undefined).pipe(Effect.asVoid)),
                ),
              ),
            restrictAuthority: () =>
              Effect.sync(() => {
                authorityRestrictions += 1
              }),
          } satisfies ExecutionStores
          const writerFence: WriterFenceService = {
            check: Effect.void,
            transaction,
          }
          const startup = makeObserveAutonomousCycleStartup({
            accountId,
            brokerEnvironment: BrokerEnvironment.Sandbox,
            authorityGenerationHash: generationHash,
            reconciliationIntervalMs: 100,
            reconciliationPassTimeoutMs: 50,
            strategy: currentIntradayRuntime,
          })
          const loop = yield* startup({
            cycleBindingId: 'c'.repeat(64),
            recordPass: (result) => Deferred.succeed(pass, result).pipe(Effect.asVoid),
          }).pipe(Effect.provideService(AuthorityGenerationStore, executionStore))
          const fiber = yield* loop.pipe(
            Effect.provideService(BrokerRead, brokerRead),
            Effect.provideService(CycleStore, cycleStore),
            withExecutionStores(executionStore),
            withFixtureIntentStore(),
            withFixtureMutationStore(),
            Effect.provideService(WriterFence, writerFence),
            withEmptyCandidateObservations,
            provideJevTestServices,
            Effect.forkScoped({ startImmediately: true }),
          )
          yield* Deferred.await(persistenceStarted)
          yield* TestClock.adjust(51)
          const result = yield* Deferred.await(pass).pipe(Effect.timeout('1 second'))
          yield* Deferred.await(persistenceInterrupted).pipe(Effect.timeout('1 second'))
          yield* Fiber.interrupt(fiber)
          return result
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    )

    expect(observation).toMatchObject({
      result: 'FAILURE',
      operation: 'reconcile',
      failure: 'market-data',
      message: 'same-pass broker reconciliation timed out after 50ms',
    })
    expect(fencedTransactions).toBe(1)
    expect(authorityRestrictions).toBe(0)
  })

  test('binds mutation startup to the exact guarded execution program authority and strategy identity', async () => {
    for (const executionProgram of [
      sandboxExecutionProgram('9'.repeat(64)),
      sandboxExecutionProgram(generationHash, {
        ...currentIntradayRuntime.provenance.strategy,
        behaviorHash: '8'.repeat(64),
      }),
    ]) {
      const startup = makeMutationAutonomousCycleStartup({
        accountId,
        authorityGenerationHash: generationHash,
        reconciliationIntervalMs: 30_000,
        reconciliationPassTimeoutMs: 30_000,
        strategy: currentIntradayRuntime,
        executionProgram,
      })

      const exit = await Effect.runPromise(
        Effect.exit(
          startup({
            cycleBindingId: 'c'.repeat(64),
            recordPass: () => Effect.void,
          }),
        ),
      )
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isSuccess(exit)) throw new Error('mismatched mutation startup unexpectedly succeeded')
      const failure = Cause.findErrorOption(exit.cause)
      expect(Option.isSome(failure)).toBe(true)
      if (Option.isNone(failure)) throw new Error('mismatched mutation startup failed without a typed cause')

      expect(failure.value).toMatchObject({
        _tag: 'OperationalError',
        component: 'config',
        operation: 'cycle-loop',
        message: 'mutation cycle execution program does not match its account, authority generation, and strategy',
      })
    }
  })
})

test('persists the pricing quote event and its full freshness deadline for every entry target', async () => {
  const fixture = await executionLifecycleFixture()
  expect(fixture.document.entryLimitSlippageBps).toBe(5)
  expect(fixture.policy.maxAdverseSlippageBps).toBe(10)
  expect(Result.isSuccess(decodeExecutionDecisionDocument(fixture.document))).toBeTrue()
  expect(fixture.document.deltaRisk.length).toBeGreaterThan(0)
  for (const risk of fixture.document.deltaRisk) {
    expect(risk.facts?.state.entryQuote).toEqual({ eventAt: '2026-09-04T16:45:01.000Z', maximumAgeMs: 10_000 })
    expect(risk.evaluation.decision.expiresAt).toBe('2026-09-04T16:45:11.000Z')
    expect(risk.evaluation.input.freshUntil).toBe(risk.evaluation.decision.expiresAt)
    const facts = risk.facts
    if (facts === undefined) throw new Error('entry is missing durable risk facts')
    const reference = BigInt(facts.state.referencePriceMicros)
    const limit = BigInt(facts.state.expectedExecutionPriceMicros)
    expect(limit).toBe(reference)
  }
  const { contentHash: _contentHash, ...material } = fixture.document
  expect(Result.isFailure(makeExecutionDecisionDocument({ ...material, entryLimitSlippageBps: 6 }))).toBeTrue()
  expect(Result.isFailure(makeExecutionDecisionDocument({ ...material, closeLimitSlippageBps: 10 }))).toBeTrue()
  const { entryLimitSlippageBps: _allowance, ...withoutAllowance } = material
  const unpadded = Result.getOrThrow(makeExecutionDecisionDocument(withoutAllowance))
  expect(unpadded.deltaRisk).toEqual(fixture.document.deltaRisk)
})

test('decision construction crossing the admission lease cannot bind its completed decision', async () => {
  const fixture = await executionLifecycleFixture()
  expect(Result.getOrThrow(decideDecisionBinding(cycle, fixture.document, fixture.document.createdAt, []))._tag).toBe(
    'Persist',
  )
  const late = Result.getOrThrow(
    decideDecisionBinding(cycle, fixture.document, utcInstantFromEpochMillis(unusedEntryExpiresAt(cycle)), []),
  )
  expect(late._tag).toBe('Block')
  if (late._tag !== 'Block') throw new Error('Expected expired admission')
  expect(late.reason).toBe(CycleTerminalReason.UnusedEntryExpired)
})

test('recovery preserves a fresh admission for a real next strategy decision', async () => {
  const fixture = await executionLifecycleFixture()
  let stored = cycle
  let bound: CycleDecisionDocument | undefined
  let snapshotLoads = 0
  let projectionReady = false
  const snapshots: Parameters<typeof fixtureStreamingReference>[0][] = []
  const unavailable = (name: string) => Effect.die(new Error(`unexpected recovery operation: ${name}`))
  const store: CycleStoreShape = {
    acquire: () => unavailable('acquire'),
    read: () => Effect.succeed(Option.some(stored)),
    readAuthoritySlot: () => Effect.succeed(Option.some(stored)),
    readOldestUnfinished: () =>
      Effect.sync(() => (stored.state === CycleState.Active ? Option.some(stored) : Option.none())),
    readDecisionDocument: () => Effect.sync(() => Option.fromUndefinedOr(bound)),
    activate: () => unavailable('activate'),
    bindDecision: (cycleId, document, observedAt, evidence) =>
      Effect.sync(() => {
        expect(cycleId).toBe(cycle.identity.cycleId)
        expect(document.targetPlan.status).toBe(TargetPlanStatus.Planned)
        expect(evidence?.streamingSnapshotReferences?.length).toBeGreaterThan(0)
        bound = document
        stored = decodeFixtureCycle({
          ...stored,
          bindings: { snapshotId: document.bindings.snapshotId, decisionHash: document.contentHash },
          stateVersion: stored.stateVersion + 1,
          updatedAt: observedAt,
        })
        return { cycle: stored, changed: true }
      }),
    finish: (_cycleId, state, observedAt) =>
      Effect.sync(() => {
        stored = decodeFixtureCycle({
          ...stored,
          state,
          stateVersion: stored.stateVersion + 1,
          updatedAt: observedAt,
          terminalAt: observedAt,
        })
        return { cycle: stored, changed: true }
      }),
    block: () => unavailable('block'),
  }
  const intradayMarketData: IntradayMarketDataService = {
    check: Effect.suspend(() =>
      projectionReady
        ? Effect.void
        : Effect.fail(
            operationalError({
              component: 'market-data',
              operation: 'check',
              message: 'projection disconnected',
            }),
          ),
    ),
    loadSnapshot: (query) =>
      Effect.suspend(() => {
        if (!projectionReady) return Effect.fail(marketDataOperationError('load', 'projection disconnected', undefined))
        return Effect.sync(() => {
          snapshotLoads += 1
          const snapshot = streamingFixtureFromRaw(
            makeIntradayMomentumTestSnapshot(
              currentIntradayProtocol,
              { ...query, archiveWatermarks: [] },
              { NVDA: 0.02 },
              10,
            ),
            query,
          ).snapshot
          snapshots.push(snapshot)
          return snapshot
        })
      }),
    verifyReference: fixtureStreamingReference,
  }
  const services = makeExactReconciliationServices(Authority.Execution)
  const executionStore = services.executionStore
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const beforeOpenAt = utcInstantFromEpochMillis(Date.parse(cycle.window.submissionOpenAt) - 1_000)
      stored = yield* Schema.decodeUnknownEffect(
        AutonomousCycleSchema,
        strictParseOptions,
      )({ ...cycle, createdAt: beforeOpenAt, updatedAt: beforeOpenAt })
      yield* TestClock.setTime(Date.parse(beforeOpenAt))
      const beforeOpen = yield* runAutonomousCyclePass(
        {
          cycleBindingId: cycle.identity.qualificationRunId,
          accountId,
          strategyName: 'jev',
          strategyProtocolHash: fixture.preparation.strategyProtocolHash,
          executionPolicy: fixture.preparation.executionPolicy,
          nextEntryWindowReadiness: () => Effect.succeed(Option.none()),
          buildDecision: () => unavailable('build decision before submission opens'),
          buildDecisionEvidence: () => unavailable('verify decision before submission opens'),
        },
        stored,
      )
      expect(beforeOpen).toMatchObject({
        outcome: 'RECOVERED',
        action: 'WAITING',
        waitReason: 'AWAITING_SUBMISSION_OPEN',
        observedAt: beforeOpenAt,
      })
      stored = cycle
      yield* TestClock.setTime(Date.parse(evaluatedAt))
      const input = { ...fixture.input, intradayMarketData }
      const startup = { cycleBindingId: cycle.identity.qualificationRunId, recordPass: () => Effect.void }
      const restricted = yield* yield* makeMutationAutonomousCycleStartupProduction(
        input,
        'RecoveryOnly',
        buildMutationShadowCycleDecision,
      )(startup)
      const held = yield* restricted.advance
      expect(held.result).toMatchObject({ outcome: 'WINDOW_CLOSED' })
      expect(stored.state).toBe(CycleState.Active)
      expect(snapshotLoads).toBe(0)
      const active = yield* yield* makeMutationAutonomousCycleStartupProduction(
        input,
        'Mutation',
        buildMutationShadowCycleDecision,
      )(startup)
      const unhealthy = yield* active.advance
      expect(unhealthy.observation).toMatchObject({ result: 'FAILURE', failure: 'market-data' })
      expect(snapshotLoads).toBe(0)
      projectionReady = true
      yield* TestClock.setTime(Date.parse(evaluatedAt))
      const evaluated = yield* runAutonomousCyclePass<ObserveDecisionRuntime>(
        {
          cycleBindingId: cycle.identity.qualificationRunId,
          accountId,
          strategyName: 'jev',
          strategyProtocolHash: fixture.preparation.strategyProtocolHash,
          executionPolicy: fixture.preparation.executionPolicy,
          nextEntryWindowReadiness: () => Effect.succeed(Option.none()),
          buildDecision: (subject) =>
            mutationDecisionBuilder(
              input,
              fixture.preparation,
              fixture.policy,
              buildMutationShadowCycleDecision,
            )(subject, Effect.succeed(reconciliationResultAt(evaluatedAt))),
          buildDecisionEvidence: () =>
            Effect.forEach(snapshots, fixtureStreamingReference).pipe(
              Effect.map((references) => ({
                streamingSnapshotReferences: references.filter(
                  (reference) => reference.schemaVersion === 'bayn.streaming-snapshot-reference.v1',
                ),
              })),
              Effect.mapError(
                (cause) =>
                  new CycleDecisionBuildError({
                    failure: 'market-data',
                    message: 'Fixture reference verification failed',
                    cause,
                  }),
              ),
            ),
        },
        stored,
      )
      expect(evaluated).toMatchObject({ outcome: 'RECOVERED', action: 'BOUND_DECISION' })
      return { evaluated, document: bound, cycle: stored }
    }).pipe(
      Effect.provideService(BrokerRead, { ...services.brokerRead, marketCalendar: calendarRead([]) }),
      Effect.provideService(CycleStore, store),
      withExecutionStores(executionStore),
      withFixtureIntentStore(),
      withFixtureMutationStore(),
      Effect.provideService(WriterFence, services.writerFence),
      withEmptyCandidateObservations,
      provideJevTestServices,
      Effect.provide(TestClock.layer()),
    ),
  )
  expect(snapshotLoads).toBeGreaterThan(0)
  expect(result.document?.targetPlan.status).toBe(TargetPlanStatus.Planned)
  expect(result.cycle.bindings.decisionHash).toBe(result.document?.contentHash)
})

test('ablation uses native risk, entry protection and exact policy-bound execution evidence', async () => {
  const policy = makeEntryAblationPolicy(fixtureProtocol)
  const identity = Result.getOrThrow(entryAblationStrategyIdentity(policy))
  const strategy = makeEntryAblationRuntime(policy, { ...fixtureRuntime.provenance, strategy: identity.strategy })
  const result = await executionLifecycleFixture(undefined, strategy, (input) =>
    Effect.gen(function* () {
      const native = yield* buildMutationShadowCycleDecision(input).pipe(Effect.result)
      expect(Result.isFailure(native)).toBe(true)
      if (Result.isFailure(native))
        expect(native.failure).toMatchObject({
          _tag: 'OperationalError',
          message: 'Native entry requires the source-controlled Jev protocol',
        })
      return yield* buildResearchMutationCycleDecision(input)
    }),
  )
  expect(result.preparation.strategyProtocolHash).toBe(identity.protocolHash)
  expect(result.document.strategyDecision?.schemaVersion).toBe('bayn.entry-ablation-target.v1')
  expect(result.document.targetPlan.intentTargets.length).toBeGreaterThan(0)
  expect(result.intent.protection?._tag).toBe('Bracket')
  expect(result.document.bindings.strategyProtocolHash).toBe(identity.protocolHash)
  expect(Result.isSuccess(Schema.decodeUnknownResult(ExecutionDecisionDocumentSchema)(result.document))).toBe(true)
  const { contentHash: _, ...material } = result.document
  const relabeled = {
    ...material,
    bindings: {
      ...material.bindings,
      strategyProtocolHash: makeStrategyProtocolHash(fixtureRuntime.provenance.strategy),
    },
  }
  expect(
    Result.isFailure(
      Schema.decodeUnknownResult(ExecutionDecisionDocumentSchema)({
        ...relabeled,
        contentHash: Result.getOrThrow(canonicalHashV1Result(relabeled)),
      }),
    ),
  ).toBe(true)
  for (const strategyIdentity of [
    fixtureRuntime.provenance.strategy,
    {
      ...identity.strategy,
      behaviorHash: fixtureRuntime.provenance.strategy.behaviorHash,
    },
  ]) {
    expect(
      Result.isFailure(
        prepareObserveStartup({
          ...result.input,
          strategy: { ...strategy, provenance: { ...strategy.provenance, strategy: strategyIdentity } },
        }),
      ),
    ).toBe(true)
  }
})

const makeTwoIntentEntryDoc = async (fixture: Awaited<ReturnType<typeof executionLifecycleFixture>>) => {
  const baseDoc = fixture.document
  if (baseDoc.targetPlan.status !== TargetPlanStatus.Planned) {
    throw new Error('expected planned targetPlan')
  }
  const firstIntent = fixture.intent
  const firstTargetIntent = baseDoc.targetPlan.intentTargets[0]!
  const firstTarget = baseDoc.targetPlan.targets.find((target) => target.symbol === firstTargetIntent.symbol)!
  const firstRiskBinding = baseDoc.deltaRisk[0]!
  const secondSymbol = firstTargetIntent.symbol === 'MSFT' ? 'AAPL' : 'MSFT'
  const secondTargetIntent = { ...firstTargetIntent, symbol: secondSymbol }
  const secondTarget = { ...firstTarget, symbol: secondSymbol }
  const secondIntent = await Effect.runPromise(
    planExecutionIntent(
      {
        schemaVersion: 'bayn.intent-plan.v3',
        ...secondTargetIntent,
        notionalLimitMicros: firstRiskBinding.notionalLimitMicros,
        limitPriceMicros: firstRiskBinding.limitPriceMicros,
        ...(firstRiskBinding.protection === undefined ? {} : { protection: firstRiskBinding.protection }),
        createdAt: baseDoc.createdAt,
      },
      {
        authority: {
          schemaVersion: 'bayn.paper-authority.v1',
          generationHash: baseDoc.bindings.authorityGenerationHash,
          maximum: Authority.Execution,
          effective: Authority.Execution,
          kill: KillState.Clear,
          version: 1,
          updatedAt: baseDoc.createdAt,
        },
      },
    ),
  )
  const { decisionId: _firstDecisionId, ...secondDecisionMaterial } = {
    ...firstRiskBinding.evaluation.decision,
    intentId: secondIntent.intentId,
  }
  const secondRiskDecision = {
    ...secondDecisionMaterial,
    decisionId: Result.getOrThrow(canonicalHashV1Result(secondDecisionMaterial)),
  }
  const multiDoc: typeof baseDoc = {
    ...baseDoc,
    orderedIntentIds: [firstIntent.intentId, secondIntent.intentId],
    targetPlan: {
      ...baseDoc.targetPlan,
      targets: [...baseDoc.targetPlan.targets.filter((target) => target.symbol !== secondSymbol), secondTarget],
      intentTargets: [firstTargetIntent, secondTargetIntent],
    },
    deltaRisk: [
      firstRiskBinding,
      {
        ...firstRiskBinding,
        evaluation: { ...firstRiskBinding.evaluation, decision: secondRiskDecision },
      },
    ],
  }
  return { baseDoc, firstIntent, secondIntent, secondRiskDecision, multiDoc }
}

test('multi-intent ObservePending does not starve a ready intent behind an earlier intent in MUTATION_RECOVERY_BACKOFF', async () => {
  const fixture = await executionLifecycleFixture()
  const { baseDoc, firstIntent, secondIntent, multiDoc } = await makeTwoIntentEntryDoc(fixture)
  const observedAt = utcInstantFromEpochMillis(Date.parse(baseDoc.createdAt) + 5_000)
  // Intent #1 submitted at observedAt (in backoff: consistencyDelayMs = 10_000 -> due at +10_000)
  const backoffSubmit: MutationEvent = {
    schemaVersion: 'bayn.paper-mutation-event.v1',
    eventId: '1'.repeat(64),
    mutationId: '2'.repeat(64),
    intentId: firstIntent.intentId,
    sequence: 2,
    operation: MutationOperation.Submit,
    eventType: MutationEventType.SubmitAccepted,
    requestHash: '3'.repeat(64),
    consistencyDelayMs: 10_000,
    brokerOrderId: 'order-1',
    occurredAt: observedAt,
  }
  // Intent #2 submitted 2_000ms ago with consistencyDelayMs = 1_000 -> ALREADY DUE!
  const dueSubmit: MutationEvent = {
    schemaVersion: 'bayn.paper-mutation-event.v1',
    eventId: '4'.repeat(64),
    mutationId: '5'.repeat(64),
    intentId: secondIntent.intentId,
    sequence: 2,
    operation: MutationOperation.Submit,
    eventType: MutationEventType.SubmitAccepted,
    requestHash: '6'.repeat(64),
    consistencyDelayMs: 1_000,
    brokerOrderId: 'order-2',
    occurredAt: utcInstantFromEpochMillis(Date.parse(observedAt) - 2_000),
  }
  const records = new Map<string, StoredIntent>([
    [firstIntent.intentId, storedIntent(firstIntent, IntentState.Acknowledged, baseDoc.createdAt)],
    [secondIntent.intentId, storedIntent(secondIntent, IntentState.Acknowledged, baseDoc.createdAt)],
  ])
  const latestSubmits = new Map<string, MutationEvent | undefined>([
    [firstIntent.intentId, backoffSubmit],
    [secondIntent.intentId, dueSubmit],
  ])
  // Superseded generation forces the ObservePending recovery gate.
  const step = await prepareStoredExecutionStep(
    fixture,
    records.get(firstIntent.intentId)!,
    backoffSubmit,
    observedAt,
    {
      input: { ...fixture.input, authorityGenerationHash: 'f'.repeat(64) },
      records,
      latestSubmits,
      document: multiDoc,
    },
  )
  expect(step).toEqual({
    _tag: 'Execute',
    action: 'RECOVER_SUBMIT',
    intentId: secondIntent.intentId,
    observedAt,
  })
})

test('entry basket failure immediately cancels remaining resting Pending sibling entry intents', async () => {
  const fixture = await executionLifecycleFixture()
  const { baseDoc, firstIntent, secondIntent, secondRiskDecision, multiDoc } = await makeTwoIntentEntryDoc(fixture)
  const observedAt = utcInstantFromEpochMillis(Date.parse(baseDoc.createdAt) + 500)
  const acceptedSibling: MutationEvent = {
    schemaVersion: 'bayn.paper-mutation-event.v1',
    eventId: '7'.repeat(64),
    mutationId: '8'.repeat(64),
    intentId: secondIntent.intentId,
    sequence: 2,
    operation: MutationOperation.Submit,
    eventType: MutationEventType.SubmitAccepted,
    requestHash: Result.getOrThrow(canonicalHashV1Result(Result.getOrThrow(orderRequestBody(secondIntent)))),
    consistencyDelayMs: 1_000,
    brokerOrderId: 'resting-sibling-order',
    occurredAt: baseDoc.createdAt,
  }
  const restingOrder: Order = {
    schemaVersion: 'bayn.order.v3',
    accountId: secondIntent.accountId,
    brokerOrderId: 'resting-sibling-order',
    clientOrderId: secondIntent.clientOrderId,
    intentId: secondIntent.intentId,
    symbol: secondIntent.symbol,
    side: secondIntent.side,
    orderType: secondIntent.orderType,
    timeInForce: secondIntent.timeInForce,
    quantityAtoms: secondIntent.quantityAtoms,
    filledQuantityAtoms: '0',
    limitPriceMicros: secondIntent.limitPriceMicros,
    status: OrderStatus.New,
    observedAt,
  }
  const firstRiskDecision = baseDoc.deltaRisk[0]!.evaluation.decision
  const records = new Map<string, StoredIntent>([
    [
      firstIntent.intentId,
      {
        ...storedIntent(
          { ...firstIntent, riskDecisionId: firstRiskDecision.decisionId },
          IntentState.Terminal,
          observedAt,
          TerminalOutcome.Rejected,
        ),
        decision: firstRiskDecision,
      },
    ],
    [
      secondIntent.intentId,
      {
        ...storedIntent(
          { ...secondIntent, riskDecisionId: secondRiskDecision.decisionId },
          IntentState.Acknowledged,
          baseDoc.createdAt,
        ),
        decision: secondRiskDecision,
      },
    ],
  ])
  const latestSubmits = new Map<string, MutationEvent | undefined>([
    [firstIntent.intentId, undefined],
    [secondIntent.intentId, acceptedSibling],
  ])
  const restrictions: string[] = []
  const step = await prepareStoredExecutionStep(fixture, records.get(firstIntent.intentId)!, undefined, observedAt, {
    onRestriction: (reason) => restrictions.push(reason),
    records,
    latestSubmits,
    document: multiDoc,
    reconciledOrders: [restingOrder],
  })
  expect(step).toEqual({
    _tag: 'Execute',
    action: 'CANCEL',
    intentId: secondIntent.intentId,
    observedAt,
  })
  expect(restrictions).toHaveLength(1)
})

test('rejects an entry pricing quote whose remaining TTL is below execution headroom', async () => {
  const fixture = await executionLifecycleFixture()
  const buildWithAge = async (pricingQuoteAgeMs: number) => {
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(evaluatedAt))
        return yield* buildMutationShadowCycleDecision({
          authorityGenerationHash: generationHash,
          cycle,
          executionModel: fixture.preparation.executionModel,
          policy: fixture.policy,
          strategy: fixtureRuntime,
          reconcile: Effect.succeed(reconciliationResultAt(evaluatedAt)),
          intradayMarketData: {
            ...fixture.input.intradayMarketData,
            loadSnapshot: (query) =>
              Effect.gen(function* () {
                const snapshot = yield* fixture.input.intradayMarketData.loadSnapshot(query)
                if (query.purpose !== IntradaySnapshotPurpose.EntryPricing) return snapshot
                const agedAt = new Date(Date.parse(query.observedAt) - pricingQuoteAgeMs).toISOString()
                return streamingFixtureFromRaw(
                  {
                    ...snapshot,
                    quotes: snapshot.quotes.map((quote) =>
                      quote.symbol === 'NVDA' ? { ...quote, eventAt: agedAt, ingestedAt: agedAt } : quote,
                    ),
                  },
                  query,
                ).snapshot
              }),
          },
        })
      }).pipe((program) => provideDecisionServices(program, calendarRead([])), Effect.provide(TestClock.layer())),
    )
    return exit
  }

  // Reproduces Dec 24 TSLA #2: 8,998ms old quote leaves only 1,002ms (< 2,000ms) TTL.
  const staleExit = await buildWithAge(8_998)
  expect(Exit.isFailure(staleExit)).toBe(true)
  if (Exit.isSuccess(staleExit)) throw new Error('stale entry quote must not be admitted')
  expect(Option.getOrThrow(Cause.findErrorOption(staleExit.cause))).toMatchObject({
    _tag: 'ObserveDecisionAwaitingSignal',
    readiness: {
      reason: DecisionReadinessReason.SnapshotStale,
      message: expect.stringContaining('insufficient remaining TTL headroom'),
    },
  })

  // Just below the boundary: 8,001ms old quote leaves 1,999ms (< 2,000ms) headroom and is rejected.
  const boundaryStaleExit = await buildWithAge(8_001)
  expect(Exit.isFailure(boundaryStaleExit)).toBe(true)
  if (Exit.isSuccess(boundaryStaleExit)) throw new Error('quote below 2,000ms TTL headroom must not be admitted')

  // Exactly at the boundary: 8,000ms old quote leaves 2,000ms (>= 2,000ms) headroom and is admitted.
  const freshExit = await buildWithAge(8_000)
  expect(Exit.isSuccess(freshExit)).toBe(true)
})

test('rejects entry when broker reconciliation headroom expires during pricing snapshot load', async () => {
  const fixture = await executionLifecycleFixture()
  const protocol = fixtureRuntime.definition.parameters
  const evaluatedAtMs = Date.parse(evaluatedAt)

  const exit = await Effect.runPromiseExit(
    Effect.gen(function* () {
      yield* TestClock.setTime(evaluatedAtMs)
      return yield* buildMutationShadowCycleDecision({
        authorityGenerationHash: generationHash,
        cycle,
        executionModel: fixture.preparation.executionModel,
        policy: fixture.policy,
        strategy: fixtureRuntime,
        reconcile: Effect.succeed(reconciliationResultAt(evaluatedAt)),
        reconcileForPricing: () =>
          Effect.succeed({
            reconciliation: reconciliationResultAt(evaluatedAt),
            // Headroom covers pricingAt + maximumQuoteAgeMs, but not after a 1,500ms snapshot read.
            freshUntil: evaluatedAtMs + protocol.maximumQuoteAgeMs + 500,
          }),
        intradayMarketData: {
          ...fixture.input.intradayMarketData,
          loadSnapshot: (query) =>
            Effect.gen(function* () {
              const snapshot = yield* fixture.input.intradayMarketData.loadSnapshot(query)
              if (query.purpose !== IntradaySnapshotPurpose.EntryPricing) return snapshot
              yield* TestClock.adjust(1_500)
              return snapshot
            }),
        },
      })
    }).pipe((program) => provideDecisionServices(program, calendarRead([])), Effect.provide(TestClock.layer())),
  )

  expect(Exit.isFailure(exit)).toBe(true)
  if (Exit.isSuccess(exit)) throw new Error('expected broker headroom exhaustion rejection')
  expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toMatchObject({
    _tag: 'ObserveDecisionAwaitingSignal',
    readiness: {
      reason: DecisionReadinessReason.InferenceUnavailable,
    },
  })
})

test('rejects short-TTL entry pricing quote (maximumAgeMs <= 2,000ms) once already expired at evaluatedAt', async () => {
  const fixture = await executionLifecycleFixture()
  const evaluatedAtMs = Date.parse(evaluatedAt)

  const exit = await Effect.runPromiseExit(
    Effect.gen(function* () {
      yield* TestClock.setTime(evaluatedAtMs)
      return yield* buildMutationShadowCycleDecision({
        authorityGenerationHash: generationHash,
        cycle,
        executionModel: fixture.preparation.executionModel,
        policy: fixture.policy,
        strategy: fixtureRuntime,
        reconcile: Effect.succeed(reconciliationResultAt(evaluatedAt)),
        intradayMarketData: {
          ...fixture.input.intradayMarketData,
          loadSnapshot: (query) =>
            Effect.gen(function* () {
              const snapshot = yield* fixture.input.intradayMarketData.loadSnapshot(query)
              if (query.purpose !== IntradaySnapshotPurpose.EntryPricing) return snapshot
              const freshAt = new Date(Date.parse(query.observedAt) - 500).toISOString()
              const shortTtl = streamingFixtureFromRaw(
                {
                  ...snapshot,
                  quotes: snapshot.quotes.map((quote) =>
                    quote.symbol === 'NVDA' ? { ...quote, eventAt: freshAt, ingestedAt: freshAt } : quote,
                  ),
                },
                { ...query, maximumQuoteAgeMs: 1_500 },
              ).snapshot
              yield* TestClock.adjust(1_000)
              return shortTtl
            }),
        },
      })
    }).pipe((program) => provideDecisionServices(program, calendarRead([])), Effect.provide(TestClock.layer())),
  )

  expect(Exit.isFailure(exit)).toBe(true)
  if (Exit.isSuccess(exit)) throw new Error('expected expired short-TTL quote rejection')
  expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toMatchObject({
    _tag: 'ObserveDecisionAwaitingSignal',
    readiness: {
      reason: DecisionReadinessReason.SnapshotStale,
      message: expect.stringContaining('insufficient remaining TTL headroom'),
    },
  })
})

test('returns recoverable InferenceExpired when selected SHORT target equityShortEligibility ages out before pricing completes', async () => {
  const fixture = await executionLifecycleFixture()
  const evaluatedAtMs = Date.parse(evaluatedAt)
  const native = nativeJevFixture(JevPurpose.Entry, evaluatedAt, accountId)
  const baseDecision = Result.getOrThrow(decideJevEntry(nativeJevDecisionEvidence(native)))
  const selectedSymbol = baseDecision.selectedSymbols[0]
  if (selectedSymbol === undefined) throw new Error('expected selected symbol in native fixture')
  const basePlan = baseDecision.exitPolicy.plans[selectedSymbol]
  if (basePlan === undefined) throw new Error('expected exit plan in native fixture')
  const staleEligibilityAt = new Date(evaluatedAtMs - 15_001).toISOString()
  const input = {
    authorityGenerationHash: generationHash,
    cycle,
    executionModel: fixture.preparation.executionModel,
    policy: fixture.policy,
    strategy: fixtureRuntime,
    reconcile: Effect.succeed(reconciliationResultAt(evaluatedAt)),
    reconcileForPricing: () =>
      Effect.succeed({
        reconciliation: reconciliationResultAt(evaluatedAt),
        freshUntil: evaluatedAtMs + 30_000,
      }),
    intradayMarketData: fixture.input.intradayMarketData,
  }
  const prep = Result.getOrThrow(prepareObserveDecisionReads(input))
  const exit = await Effect.runPromiseExit(
    Effect.gen(function* () {
      yield* TestClock.setTime(evaluatedAtMs)
      const read = yield* readObserveDecisionFacts(input, prep, Authority.Execution)
      const sessionBinding = yield* Effect.fromResult(prepareExecutionSessionBinding(input, read.facts))
      return yield* compileObserveStrategyDecision(
        input,
        read.facts,
        sessionBinding,
        Authority.Execution,
        read.portfolio,
        () =>
          Effect.gen(function* () {
            const query = yield* Effect.fromResult(
              jevObservationQuery(
                cycle,
                fixtureRuntime.definition.parameters,
                sessionBinding.calendar,
                evaluatedAt,
                JevPurpose.Entry,
              ),
            )
            const snap = yield* fixture.input.intradayMarketData.loadSnapshot(query)
            const liveBid = snap.latestQuotes[selectedSymbol]?.bidPrice
            if (liveBid === undefined) throw new Error(`missing live bid quote for ${selectedSymbol}`)
            const minEntryMicros = BigInt(Math.floor(liveBid * 1_000_000)) - 10_000n
            const shortPlan = {
              schemaVersion: 'bayn.jev-short-funded-exit-plan.v1' as const,
              levels: {
                schemaVersion: 'bayn.jev-short-strategy-exit-plan.v1' as const,
                positionSide: 'SHORT' as const,
                rule: 'source-anchored-complete-plan' as const,
                proposalId: 'd'.repeat(64),
                source: basePlan.levels.source,
                symbol: selectedSymbol,
                sourceStartAt: basePlan.levels.sourceStartAt,
                sourceEndAt: basePlan.levels.sourceEndAt,
                maximumHoldingMinutes: basePlan.levels.maximumHoldingMinutes,
                minimumEntryPriceMicros: String(minEntryMicros),
                profitLimitPriceMicros: String(minEntryMicros - 2_000_000n),
                stopPriceMicros: String(minEntryMicros + 2_000_000n),
                stopLimitPriceMicros: String(minEntryMicros + 3_000_000n),
              },
              maximumQuantityAtoms: basePlan.maximumQuantityAtoms,
              saleNetProceedsMicros: '100000000',
              collateralMicros: '100000000',
              estimatedStopPnlMicros: '-1000000',
              estimatedTargetPnlMicros: '1000000',
            }
            const shortDecision = {
              ...baseDecision,
              targetWeights: { [selectedSymbol]: -0.25 },
              exitPolicy: {
                ...baseDecision.exitPolicy,
                plans: {
                  [selectedSymbol]: shortPlan as unknown as typeof basePlan,
                },
              },
              evidence: {
                ...baseDecision.evidence,
                observation: {
                  ...baseDecision.evidence.observation,
                  equityShortEligibility: {
                    [selectedSymbol]: shortEligibilityFixture(accountId, selectedSymbol, staleEligibilityAt),
                  },
                },
              },
            }
            return { snapshot: snap, decision: shortDecision }
          }),
      )
    }).pipe((program) => provideDecisionServices(program, calendarRead([])), Effect.provide(TestClock.layer())),
  )

  expect(Exit.isFailure(exit)).toBe(true)
  if (Exit.isSuccess(exit)) throw new Error('expected stale short eligibility rejection')
  const error = Cause.findErrorOption(exit.cause)
  if (Option.isNone(error)) throw new Error(`expected typed error, got cause: ${Cause.pretty(exit.cause)}`)
  expect(error.value).toMatchObject({
    _tag: 'ObserveDecisionAwaitingSignal',
    readiness: {
      reason: DecisionReadinessReason.InferenceExpired,
    },
  })
})

test('recovers cleanly with a fresh execution quote after an initial stale pricing wait', async () => {
  const fixture = await executionLifecycleFixture()
  const evaluatedAtMs = Date.parse(evaluatedAt)
  let pricingAttempt = 0
  const runAttempt = async () =>
    Effect.runPromiseExit(
      Effect.gen(function* () {
        yield* TestClock.setTime(evaluatedAtMs)
        return yield* buildMutationShadowCycleDecision({
          authorityGenerationHash: generationHash,
          cycle,
          executionModel: fixture.preparation.executionModel,
          policy: fixture.policy,
          strategy: fixtureRuntime,
          reconcile: Effect.succeed(reconciliationResultAt(evaluatedAt)),
          intradayMarketData: {
            ...fixture.input.intradayMarketData,
            loadSnapshot: (query) =>
              Effect.gen(function* () {
                const snapshot = yield* fixture.input.intradayMarketData.loadSnapshot(query)
                if (query.purpose !== IntradaySnapshotPurpose.EntryPricing) return snapshot
                pricingAttempt += 1
                const ageMs = pricingAttempt === 1 ? 8_998 : 1_000
                const quoteAt = new Date(Date.parse(query.observedAt) - ageMs).toISOString()
                return streamingFixtureFromRaw(
                  {
                    ...snapshot,
                    quotes: snapshot.quotes.map((quote) =>
                      quote.symbol === 'NVDA' ? { ...quote, eventAt: quoteAt, ingestedAt: quoteAt } : quote,
                    ),
                  },
                  query,
                ).snapshot
              }),
          },
        })
      }).pipe((program) => provideDecisionServices(program, calendarRead([])), Effect.provide(TestClock.layer())),
    )

  const first = await runAttempt()
  expect(Exit.isFailure(first)).toBe(true)
  if (Exit.isSuccess(first)) throw new Error('first attempt with stale quote must wait')
  expect(Option.getOrThrow(Cause.findErrorOption(first.cause))).toMatchObject({
    _tag: 'ObserveDecisionAwaitingSignal',
    readiness: { reason: DecisionReadinessReason.SnapshotStale },
  })

  const second = await runAttempt()
  expect(Exit.isSuccess(second)).toBe(true)
})
