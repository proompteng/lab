import { describe, expect, test } from 'bun:test'
import { Effect, Option, Result, Schema } from 'effect'

import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { makeInitialCycle } from '../cycle/store/decisions'
import { CycleState } from '../cycle/model'
import {
  AccountStatus,
  Authority,
  KillState,
  OrderSide,
  OrderType,
  ReconciliationStatus,
  TimeInForce,
  type AccountSnapshot,
  type Order,
  type Position,
  type Reconciliation,
} from '../execution/contracts'
import { shortEligibilityFixture } from '../execution/equity-short.test-support'
import { deriveExecutionIntentPricing } from '../execution/intent-pricing'
import { bindCycleExecutionSession } from '../execution-session'
import { canonicalHashV1Result } from '../hash'
import { JevBatchPlanVersion, JevCandidatePlanStatus, makeJevBatchResult } from '../jev/batch'
import { decodeJevResponse, prepareJevRequest } from '../jev/contract'
import { decideJevEntry } from '../jev/decision'
import { entryCompletionFixture } from '../jev/entry-inference.test-support'
import { JevOutcome, makeJevEvaluationReceipt } from '../jev/evidence'
import { currentEquityMarketProfile as equityMarketProfile } from '../jev/markets'
import { nativeJevBatchResult, nativeJevDecisionEvidence, nativeJevFixture } from '../jev/native.test-support'
import { makeJevObservation } from '../jev/observation'
import { JevPurpose } from '../jev/portfolio'
import { defaultJevProtocolDocument } from '../jev/protocol'
import { compileJevEntry } from '../jev/runtime'
import { makeJevTradingSignalBatch } from '../jev/trading-signals'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { constructSimulatedSnapshot } from '../market-data/streaming/snapshot'
import { makeClosingDecisionPlan, prepareObservePlanner } from '../observe-composition/decision-builder'
import { makeJevStrategyRuntime } from '../strategy'
import { makeRuntimeProvenanceResult } from '../contracts'
import { jevBehaviorHash } from '../jev/protocol'
import { quantityScale } from '../quantity'
import { BrokerMode, PolicySchema, StateSchema } from '../risk'
import { strictParseOptions } from '../schemas'
import { constructExecutionDecision, constructObserveShadowDecision } from '../shadow-decision'
import { ExecutionDecisionDocumentSchema } from '../shadow-decision-contract'
import { reconciledStateHash } from '../simulation-reconciliation/broker-model'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import {
  activeReplayEntrySizingScalePpm,
  ReplayEntrySizingControlSchema,
  replayEntrySizingControlSchemaVersion,
  resolveSessionRuleCutoffEpochMs,
  scaleReplayEntryQuantityAtoms,
  type ReplayEntrySizingControl,
} from './entry-sizing-control'
import {
  intradaySnapshotReferencePricesSchemaVersion,
  planTargets,
  quoteBoundTargetPlannerInputSchemaVersion,
  TargetPlanReason,
  TargetPlanStatus,
  type QuoteBoundTargetPlannerInput,
  type TargetPlannerInput,
} from './index'

const hash = (digit: string): string => digit.repeat(64)
const replayRunId = hash('7')
const replayAccountId = `replay-${replayRunId}`
const accountingHash = hash('a')

const frozenTwoSessionPilotControl: ReplayEntrySizingControl = Schema.decodeUnknownSync(
  ReplayEntrySizingControlSchema,
  strictParseOptions,
)({
  schemaVersion: replayEntrySizingControlSchemaVersion,
  timeZone: 'America/New_York',
  sessions: [
    { sessionDate: '2026-12-07', effectiveFromLocalTime: '12:00:00.000', scalePpm: 845_829 },
    { sessionDate: '2026-12-08', effectiveFromLocalTime: '12:00:00.000', scalePpm: 845_829 },
  ],
})

const dec7Calendar = Result.getOrThrow(
  normalizeMarketCalendarResult(
    [
      { date: '2026-12-07', open: '09:30', close: '16:00', session_open: '0930', session_close: '1600' },
      { date: '2026-12-08', open: '09:30', close: '16:00', session_open: '0930', session_close: '1600' },
    ],
    { start: '2026-12-07', end: '2026-12-08' },
  ),
)

const makeExactReconciliation = (
  account: AccountSnapshot,
  positions: readonly Position[],
  orders: readonly Order[],
  at: string,
): Reconciliation => {
  const stateHash = Result.getOrThrow(
    reconciledStateHash({
      account,
      positions,
      positionsObservedAt: at,
      orders,
      ordersObservedAt: at,
      accountingHash,
    }),
  )
  const material = {
    schemaVersion: 'bayn.paper-reconciliation.v1' as const,
    accountId: account.accountId,
    expectedHash: stateHash,
    observedHash: stateHash,
    status: ReconciliationStatus.Exact,
    discrepancies: [],
    reconciledAt: at,
  }
  const reconciliationId = Result.getOrThrow(
    canonicalHashV1Result({ schemaVersion: 'bayn.paper-reconciliation-id.v1', material }),
  )
  return {
    ...material,
    reconciliationId,
    contentHash: Result.getOrThrow(canonicalHashV1Result({ ...material, reconciliationId })),
  }
}

const makePlannerFixture = (options: {
  readonly accountId?: string
  readonly strategyName?: string
  readonly signalDate?: '2026-12-07' | '2026-12-08'
  readonly observedAt: string
  readonly symbol?: string
  readonly targetWeight?: number
  readonly allocationCapitalMicros?: string
  readonly equityMicros?: string
  readonly buyingPowerMicros?: string
  readonly priceMicros?: string
  readonly quantityIncrementAtoms?: string
  readonly minimumBuyNotionalMicros?: string
  readonly maximumBuyQuantityAtoms?: string
  readonly maximumSellQuantityAtoms?: string
  readonly shortEligible?: boolean
  readonly positions?: readonly Position[]
  readonly executionPurpose?: 'forced-close' | 'disjoint-entry'
  readonly entrySizingControl?: ReplayEntrySizingControl
}): QuoteBoundTargetPlannerInput => {
  const accountId = options.accountId ?? replayAccountId
  const symbol = options.symbol ?? 'AAPL'
  const signalDate = options.signalDate ?? '2026-12-07'
  const observedAt = options.observedAt
  const priorAt = new Date(Date.parse(observedAt) - 10_000).toISOString()
  const cutoffAt = new Date(Date.parse(observedAt) + 60_000).toISOString()
  const equityMicros = options.equityMicros ?? '100000000000'
  const buyingPowerMicros = options.buyingPowerMicros ?? equityMicros
  const priceMicros = options.priceMicros ?? '20000000'
  const positions = options.positions ?? []
  const account: AccountSnapshot = {
    schemaVersion: 'bayn.paper-account-snapshot.v2',
    cryptoFeeTier: null,
    accountId,
    status: AccountStatus.Active,
    currency: 'USD',
    cashMicros: equityMicros,
    buyingPowerMicros,
    equityMicros,
    observedAt: priorAt,
  }
  const reconciliation = makeExactReconciliation(account, positions, [], priorAt)
  const priceMaterial = {
    schemaVersion: intradaySnapshotReferencePricesSchemaVersion,
    signalDate,
    observedAt: priorAt,
    snapshotId: hash('2'),
    snapshotContentHash: hash('3'),
    priceReference: 'verified-adverse-quote-boundary' as const,
    priceMicros: { [symbol]: priceMicros },
    bidPriceMicros: { [symbol]: priceMicros },
    askPriceMicros: { [symbol]: priceMicros },
  }
  return {
    schemaVersion: quoteBoundTargetPlannerInputSchemaVersion,
    strategyName: options.strategyName ?? 'jev',
    cycleId: hash('1'),
    decisionHash: hash('4'),
    policyHash: hash('5'),
    accountId,
    signalDate,
    targetWeights: { [symbol]: options.targetWeight ?? 0.2 },
    referencePrices: {
      ...priceMaterial,
      contentHash: Result.getOrThrow(canonicalHashV1Result(priceMaterial)),
    },
    brokerState: {
      account,
      positions,
      positionsObservedAt: priorAt,
      orders: [],
      ordersObservedAt: priorAt,
      accountingHash,
      reconciliation,
      unknownOrderCount: 0,
    },
    precision: {
      quantityIncrementAtoms: options.quantityIncrementAtoms ?? '1000000000',
      priceIncrementMicros: '10000',
      minimumBuyNotionalMicros: options.minimumBuyNotionalMicros ?? '1000000',
    },
    allocationCapitalMicros: options.allocationCapitalMicros ?? '10000000000',
    executionTerms: {
      ...(options.executionPurpose === undefined ? {} : { executionPurpose: options.executionPurpose }),
      ...(options.shortEligible === true
        ? { equityShortEntries: { [symbol]: shortEligibilityFixture(accountId, symbol, priorAt) } }
        : {}),
      orderType: OrderType.Limit,
      timeInForce: symbol.includes('/') ? TimeInForce.ImmediateOrCancel : TimeInForce.Day,
      priceReference: 'verified-adverse-quote-boundary',
      snapshotId: hash('2'),
      snapshotContentHash: hash('3'),
      maximumBuyQuantityAtoms: { [symbol]: options.maximumBuyQuantityAtoms ?? '1000000000000' },
      maximumSellQuantityAtoms: { [symbol]: options.maximumSellQuantityAtoms ?? '1000000000000' },
    },
    ...(options.entrySizingControl === undefined ? {} : { entrySizingControl: options.entrySizingControl }),
    maximumInputAgeMs: 120_000,
    submissionCutoffAt: cutoffAt,
    observedAt,
  }
}

const makeSimulatedNativeJevEntryBase = (options: {
  readonly observedAt: string
  readonly side: 'long' | 'short'
  readonly simulated?: boolean
}) =>
  Effect.gen(function* () {
    const simulated = options.simulated ?? true
    const accountId = simulated ? replayAccountId : 'paper-live-account-1'
    const native = nativeJevFixture(
      JevPurpose.Entry,
      options.observedAt,
      accountId,
      defaultJevProtocolDocument,
      hash('8'),
      { AAPL: 0.02, AMZN: 0.01 },
      dec7Calendar,
      true,
      true,
      options.side === 'short',
    )
    const simulatedSource = (query: Parameters<typeof constructSimulatedSnapshot>[2]) =>
      ({
        runId: replayRunId,
        sourceManifestHash: hash('c'),
        marketSources: [
          {
            universeId: query.universeId,
            universeSymbolHash: query.universeSymbolHash,
            symbols: query.universe,
            topics: { ...query.sourceTopics, features: equityMarketProfile.streamingInput.featureTopic },
          },
        ] as const,
        deliveryModel: {
          schemaVersion: 'bayn.supplied-arrival-times.v1' as const,
          description: 'Deterministic replay fixture arrivals',
          tieBreak: 'availability-topic-partition-offset' as const,
        },
      }) as const
    const toSimulated = (
      cut: ReturnType<typeof streamingFixtureFromRaw>['cut'],
      query: Parameters<typeof constructSimulatedSnapshot>[2],
    ) => {
      const source = simulatedSource(query)
      return Result.getOrThrow(
        constructSimulatedSnapshot(
          {
            runId: replayRunId,
            source,
            marketSources: source.marketSources,
            projection: { ...cut.projection, epoch: `historical-${replayRunId}`, availabilityMode: 'simulated' },
            processedRecords: cut.projection.sequence,
            suppliedOffsets: cut.projection.offsets,
            lastArrival: null,
          },
          source,
          query,
        ),
      )
    }

    const decisionCapture = streamingFixtureFromRaw(native.snapshot, native.query)
    const decisionSnapshot = simulated ? toSimulated(decisionCapture.cut, decisionCapture.query) : native.snapshot
    const observation = yield* Effect.fromResult(
      makeJevObservation({
        ...native.input,
        snapshot: decisionSnapshot,
        ...(options.side === 'short'
          ? { equityShortEligibility: { AAPL: shortEligibilityFixture(accountId, 'AAPL', options.observedAt) } }
          : {}),
      }),
    )

    const evidence = (() => {
      if (options.side === 'long') {
        const baseEvidence = nativeJevDecisionEvidence({ protocol: native.protocol, observation }, true)
        return {
          ...baseEvidence,
          decidedAt: options.observedAt,
          batchResult: nativeJevBatchResult(baseEvidence.batchPlan, options.observedAt, (symbol) => symbol === 'AAPL'),
        }
      }
      const batchPlan = Result.getOrThrow(
        makeJevTradingSignalBatch({
          observation: observation.payload,
          expiresAt: new Date(Date.parse(options.observedAt) + native.protocol.inferenceValidityMs).toISOString(),
          planVersion: JevBatchPlanVersion.V8,
        }),
      )
      const initial = nativeJevBatchResult(batchPlan, options.observedAt, (symbol) => symbol === 'AAPL')
      const candidates = initial.candidates.map((candidate) => {
        if (
          candidate.symbol !== 'AAPL' ||
          candidate.status !== 'RESOLVED' ||
          candidate.receipt?.outcome.status !== JevOutcome.Completed
        )
          return candidate
        const request = batchPlan.candidates.find((row) => row.symbol === candidate.symbol)
        if (request?.status !== JevCandidatePlanStatus.Requested) throw new Error('Missing short request')
        const completion = entryCompletionFixture(request.request, options.observedAt)
        const disposition = completion.handoff.disposition
        if (disposition.status !== 'READY' || completion.jev.status !== 'RECEIVED')
          throw new Error('Missing short proposals')
        const prepared = Result.getOrThrow(prepareJevRequest(disposition.jevRequest))
        const response = Result.getOrThrow(
          decodeJevResponse(prepared.request, {
            model: prepared.request.model,
            answers: Object.fromEntries(
              Object.keys(prepared.request.questions).map((name) => [
                name,
                {
                  type: 'noul',
                  noul:
                    (name.includes('resistance_rejection') || name.includes('base_breakdown')) &&
                    !name.endsWith('_target_obstructed')
                      ? 0.9
                      : 0.1,
                },
              ]),
            ),
            usage: { input_tokens: 200, output_tokens: 0 },
          }),
        )
        const receipt = Result.getOrThrow(
          makeJevEvaluationReceipt(request.request, {
            schemaVersion: 'bayn.jev-evaluation-receipt.v3',
            requestId: request.request.requestId,
            startedAt: options.observedAt,
            completedAt: options.observedAt,
            outcome: {
              status: JevOutcome.Completed,
              completion: {
                ...completion,
                jev: {
                  status: 'RECEIVED',
                  inference: {
                    ...completion.jev.inference,
                    response,
                    responseHash: Result.getOrThrow(canonicalHashV1Result(response)),
                  },
                },
              },
            },
          }),
        )
        const resolution = { ...candidate.resolution, receiptHash: receipt.receiptHash }
        const { resolutionHash: _old, ...material } = resolution
        return {
          ...candidate,
          receipt,
          resolution: { ...material, resolutionHash: Result.getOrThrow(canonicalHashV1Result(material)) },
        }
      })
      const batchResult = Result.getOrThrow(
        makeJevBatchResult(batchPlan, {
          schemaVersion: 'bayn.jev-batch-result.v1',
          batchId: batchPlan.batchId,
          completedAt: options.observedAt,
          candidates,
        }),
      )
      return { observation: observation.payload, batchPlan, batchResult, decidedAt: options.observedAt }
    })()

    const decision = yield* Effect.fromResult(decideJevEntry(evidence))
    const { candidateEvidencePolicy: _policy, candidateSymbols: _candidates, ...pricingBase } = native.query
    const pricingQuery = {
      ...pricingBase,
      observedAt: decision.decidedAt,
      symbols: decision.selectedSymbols,
      purpose: IntradaySnapshotPurpose.EntryPricing,
    }
    const pricingCapture = streamingFixtureFromRaw(native.snapshot, pricingQuery)
    const pricingSnapshot = simulated ? toSimulated(pricingCapture.cut, pricingCapture.query) : pricingCapture.snapshot

    const compiled = yield* Effect.fromResult(compileJevEntry(decision, decisionSnapshot, pricingSnapshot))
    return {
      accountId,
      at: options.observedAt,
      native,
      decisionSnapshot,
      observation,
      decision,
      compiled,
    }
  })

const buildEntryDocumentFromBase = (
  base: Effect.Success<ReturnType<typeof makeSimulatedNativeJevEntryBase>>,
  entrySizingControl?: ReplayEntrySizingControl,
) =>
  Effect.gen(function* () {
    const { accountId, at, native, decisionSnapshot, observation, decision, compiled } = base
    const broker = observation.payload.portfolio.brokerState
    const cycle = {
      ...makeInitialCycle(native.draft, observation.payload.observedAt),
      state: CycleState.Active,
    }
    const policy = yield* Schema.decodeUnknownEffect(PolicySchema)({
      schemaVersion: 'bayn.execution-risk-policy.v4',
      accountId,
      brokerMode: BrokerMode.Execution,
      allowedSymbols: native.protocol.candidateSymbols,
      allowedOrderTypes: [OrderType.Limit],
      allowedTimeInForce: [TimeInForce.Day, TimeInForce.ImmediateOrCancel],
      maxOrderNotionalMicros: '100000000000',
      maxSymbolExposureMicros: '100000000000',
      maxGrossExposureMicros: '100000000000',
      maxNetExposureMicros: '100000000000',
      maxDailyTradedNotionalMicros: '200000000000',
      maxDailyLossMicros: '1000000000',
      maxDrawdownMicros: '1000000000',
      maxIntentAgeMs: 120_000,
      maxBrokerStateAgeMs: 120_000,
      maxMarketDataAgeMs: 120_000,
      maxAdverseSlippageBps: 100,
      maxOpenOrders: 5,
      decisionTtlMs: 120_000,
    })
    const market = compiled.executionMarketData
    const priceMaterial = {
      schemaVersion: intradaySnapshotReferencePricesSchemaVersion,
      signalDate: decisionSnapshot.manifest.sessionDate,
      observedAt: market.observedAt,
      snapshotId: market.snapshotId,
      snapshotContentHash: market.contentHash,
      priceReference: 'verified-adverse-quote-boundary' as const,
      priceMicros: compiled.priceMicros,
      bidPriceMicros: compiled.bidPriceMicros,
      askPriceMicros: compiled.askPriceMicros,
    }
    const plannerInput: QuoteBoundTargetPlannerInput = {
      schemaVersion: quoteBoundTargetPlannerInputSchemaVersion,
      strategyName: 'jev',
      cycleId: cycle.identity.cycleId,
      decisionHash: Result.getOrThrow(canonicalHashV1Result(decision)),
      policyHash: Result.getOrThrow(canonicalHashV1Result(policy)),
      accountId,
      signalDate: decisionSnapshot.manifest.sessionDate,
      targetWeights: compiled.planningTargetWeights,
      referencePrices: { ...priceMaterial, contentHash: Result.getOrThrow(canonicalHashV1Result(priceMaterial)) },
      brokerState: broker,
      precision: { ...native.protocol.executionModel.precision, quantityIncrementAtoms: '1' },
      allocationCapitalMicros: broker.account.equityMicros,
      executionTerms: {
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        priceReference: 'verified-adverse-quote-boundary',
        snapshotId: market.snapshotId,
        snapshotContentHash: market.contentHash,
        maximumBuyQuantityAtoms: compiled.maximumBuyQuantityAtoms,
        maximumSellQuantityAtoms: compiled.maximumSellQuantityAtoms,
        ...(observation.payload.equityShortEligibility === undefined
          ? {}
          : { equityShortEntries: observation.payload.equityShortEligibility }),
      },
      ...(entrySizingControl === undefined ? {} : { entrySizingControl }),
      maximumInputAgeMs: 120_000,
      submissionCutoffAt: cycle.window.submissionCutoffAt,
      observedAt: at,
    }
    const targetPlan = yield* Effect.fromResult(planTargets(plannerInput))
    const executionSession = yield* Effect.fromResult(
      bindCycleExecutionSession({
        cycle,
        executionSessionDate: decisionSnapshot.manifest.sessionDate,
        planningBrokerState: { observedAt: broker.account.observedAt, contentHash: broker.reconciliation.observedHash },
        calendar: decisionSnapshot.manifest.calendar,
        executionModel: native.protocol.executionModel,
      }),
    )
    const authorityGenerationHash = observation.payload.authorityGenerationHash
    const riskContext = {
      authority: {
        schemaVersion: 'bayn.paper-authority.v1' as const,
        generationHash: authorityGenerationHash,
        maximum: Authority.Execution,
        effective: Authority.Execution,
        kill: KillState.Clear,
        version: 1,
        updatedAt: at,
      },
      authorityObservedAt: at,
      unknownMutationCount: 0,
      dailyTradedNotionalMicros: '0',
      dayStartEquityMicros: broker.account.equityMicros,
      peakEquityMicros: broker.account.equityMicros,
    }
    const riskInputs = yield* Effect.forEach(targetPlan.intentTargets, (target) =>
      Effect.gen(function* () {
        const planned = targetPlan.targets.find((item) => item.symbol === target.symbol)
        if (planned === undefined) return yield* Effect.die('Missing planned target')
        const pricing = yield* Effect.fromResult(
          deriveExecutionIntentPricing({
            ...target,
            quantityAtoms: BigInt(target.quantityAtoms),
            referencePriceMicros: BigInt(planned.referencePriceMicros),
            limitSlippageBps: 5n,
          }),
        )
        return {
          symbol: target.symbol,
          notionalLimitMicros: pricing.notionalLimitMicros.toString(),
          limitPriceMicros: pricing.expectedExecutionPriceMicros.toString(),
          state: yield* Schema.decodeUnknownEffect(StateSchema)({
            schemaVersion: 'bayn.paper-risk-state.v2',
            brokerMode: BrokerMode.Execution,
            ...broker,
            ...riskContext,
            marketDataSymbol: target.symbol,
            marketDataHash: market.contentHash,
            executionMarketDataHash: market.contentHash,
            referencePriceMicros: planned.referencePriceMicros,
            expectedExecutionPriceMicros: pricing.expectedExecutionPriceMicros.toString(),
            marketDataObservedAt: market.observedAt,
            entryQuote: compiled.entryQuotes[target.symbol],
            ...(observation.payload.equityShortEligibility?.[target.symbol] === undefined
              ? {}
              : { equityShortEligibility: observation.payload.equityShortEligibility[target.symbol] }),
            executionSession,
            reservedBuyingPowerMicros: '0',
            evaluatedAt: at,
          }),
        }
      }),
    )
    const document = yield* constructExecutionDecision({
      cycle,
      snapshot: {
        snapshotId: decisionSnapshot.manifest.snapshotId,
        contentHash: decisionSnapshot.manifest.contentHash,
        finalizedAt: decisionSnapshot.manifest.observedAt,
      },
      compiledDecision: decision,
      ...(compiled.decisionMarketData === undefined ? {} : { decisionMarketData: compiled.decisionMarketData }),
      ...(compiled.executionMarketDataRows === undefined
        ? {}
        : { executionMarketDataRows: compiled.executionMarketDataRows }),
      executionMarketData: market,
      plannerInput,
      targetPlan,
      policy,
      riskInputs,
      entryLimitSlippageBps: 5,
      authorityGenerationHash,
      executionSession,
      riskContext,
    })
    return { document, decision, plannerInput, targetPlan }
  })

describe('replay entry sizing control', () => {
  test('enforces half-open America/New_York boundaries across fixed sessions and DST transitions', () => {
    // 2026-12-07 & 2026-12-08 are EST (UTC-5): 12:00:00.000 America/New_York === 17:00:00.000Z.
    expect(resolveSessionRuleCutoffEpochMs('2026-12-07', '12:00:00.000', 'America/New_York')).toEqual(
      Option.some(Date.parse('2026-12-07T17:00:00.000Z')),
    )
    expect(activeReplayEntrySizingScalePpm(frozenTwoSessionPilotControl, '2026-12-07T14:30:00.000Z')).toBeUndefined()
    expect(activeReplayEntrySizingScalePpm(frozenTwoSessionPilotControl, '2026-12-07T16:59:59.999Z')).toBeUndefined()
    expect(activeReplayEntrySizingScalePpm(frozenTwoSessionPilotControl, '2026-12-07T17:00:00.000Z')).toBe(845_829)
    expect(activeReplayEntrySizingScalePpm(frozenTwoSessionPilotControl, '2026-12-07T20:59:59.999Z')).toBe(845_829)

    // Session 2 morning resets to unchanged before noon ET and engages again at noon ET inclusive.
    expect(activeReplayEntrySizingScalePpm(frozenTwoSessionPilotControl, '2026-12-08T14:30:00.000Z')).toBeUndefined()
    expect(activeReplayEntrySizingScalePpm(frozenTwoSessionPilotControl, '2026-12-08T16:59:59.999Z')).toBeUndefined()
    expect(activeReplayEntrySizingScalePpm(frozenTwoSessionPilotControl, '2026-12-08T17:00:00.000Z')).toBe(845_829)

    // Sessions outside the immutable arm schedule remain unchanged.
    expect(activeReplayEntrySizingScalePpm(frozenTwoSessionPilotControl, '2026-12-09T17:00:00.000Z')).toBeUndefined()

    // EDT (UTC-4) resolves noon America/New_York to 16:00:00.000Z rather than a hardcoded EST offset.
    const edtControl = Schema.decodeUnknownSync(
      ReplayEntrySizingControlSchema,
      strictParseOptions,
    )({
      schemaVersion: replayEntrySizingControlSchemaVersion,
      timeZone: 'America/New_York',
      sessions: [{ sessionDate: '2026-09-04', effectiveFromLocalTime: '12:00:00.000', scalePpm: 845_829 }],
    })
    expect(activeReplayEntrySizingScalePpm(edtControl, '2026-09-04T15:59:59.999Z')).toBeUndefined()
    expect(activeReplayEntrySizingScalePpm(edtControl, '2026-09-04T16:00:00.000Z')).toBe(845_829)
  })

  test('floors conservative integer and fractional lots without upscaling or floating-point drift', () => {
    expect(scaleReplayEntryQuantityAtoms(100n * quantityScale, quantityScale, 845_829)).toBe(84n * quantityScale)
    expect(scaleReplayEntryQuantityAtoms(-100n * quantityScale, quantityScale, 845_829)).toBe(-84n * quantityScale)
    expect(scaleReplayEntryQuantityAtoms(10n * quantityScale, quantityScale, 845_829)).toBe(8n * quantityScale)
    expect(scaleReplayEntryQuantityAtoms(7n * quantityScale, quantityScale, 845_829)).toBe(5n * quantityScale)
    expect(scaleReplayEntryQuantityAtoms(2n * quantityScale, quantityScale, 845_829)).toBe(1n * quantityScale)
    expect(scaleReplayEntryQuantityAtoms(1n * quantityScale, quantityScale, 845_829)).toBe(0n)
    expect(scaleReplayEntryQuantityAtoms(-1n * quantityScale, quantityScale, 845_829)).toBe(0n)
    expect(scaleReplayEntryQuantityAtoms(1_000_000_000n, 1_000_000n, 845_829)).toBe(845_000_000n)
    expect(scaleReplayEntryQuantityAtoms(1_000_000_000n, 1n, 845_829)).toBe(845_829_000n)
  })

  test('rejects invalid arm schedules, duplicate/unsorted dates, non-conservative scales, and DST ambiguities', () => {
    const decode = Schema.decodeUnknownResult(ReplayEntrySizingControlSchema, strictParseOptions)
    for (const bad of [
      { schemaVersion: replayEntrySizingControlSchemaVersion, timeZone: 'America/New_York', sessions: [] },
      {
        schemaVersion: replayEntrySizingControlSchemaVersion,
        timeZone: 'Invalid/Zone',
        sessions: [{ sessionDate: '2026-12-07', effectiveFromLocalTime: '12:00:00.000', scalePpm: 845_829 }],
      },
      {
        schemaVersion: replayEntrySizingControlSchemaVersion,
        timeZone: 'America/New_York',
        sessions: [
          { sessionDate: '2026-12-08', effectiveFromLocalTime: '12:00:00.000', scalePpm: 845_829 },
          { sessionDate: '2026-12-07', effectiveFromLocalTime: '12:00:00.000', scalePpm: 845_829 },
        ],
      },
      {
        schemaVersion: replayEntrySizingControlSchemaVersion,
        timeZone: 'America/New_York',
        sessions: [
          { sessionDate: '2026-12-07', effectiveFromLocalTime: '12:00:00.000', scalePpm: 845_829 },
          { sessionDate: '2026-12-07', effectiveFromLocalTime: '12:00:00.000', scalePpm: 845_829 },
        ],
      },
      {
        schemaVersion: replayEntrySizingControlSchemaVersion,
        timeZone: 'America/New_York',
        sessions: [{ sessionDate: '2026-12-07', effectiveFromLocalTime: '12:00:00.000', scalePpm: 0 }],
      },
      {
        schemaVersion: replayEntrySizingControlSchemaVersion,
        timeZone: 'America/New_York',
        sessions: [{ sessionDate: '2026-12-07', effectiveFromLocalTime: '12:00:00.000', scalePpm: 1_000_000 }],
      },
      // Spring-forward nonexistent wall time in America/New_York
      {
        schemaVersion: replayEntrySizingControlSchemaVersion,
        timeZone: 'America/New_York',
        sessions: [{ sessionDate: '2026-03-08', effectiveFromLocalTime: '02:30:00.000', scalePpm: 845_829 }],
      },
      // Fall-back ambiguous wall time in America/New_York
      {
        schemaVersion: replayEntrySizingControlSchemaVersion,
        timeZone: 'America/New_York',
        sessions: [{ sessionDate: '2026-11-01', effectiveFromLocalTime: '01:30:00.000', scalePpm: 845_829 }],
      },
    ]) {
      expect(Result.isFailure(decode(bad))).toBe(true)
    }
  })

  test('produces 100/100 incumbent, 100/84 noon control, and distinguishes 84/84 all-day cap on constant inputs (long & short)', () => {
    const beforeNoon = '2026-12-07T16:59:59.999Z'
    const atNoon = '2026-12-07T17:00:00.000Z'

    for (const side of ['long', 'short'] as const) {
      const base = {
        targetWeight: side === 'long' ? 0.2 : -0.2,
        shortEligible: side === 'short',
        allocationCapitalMicros: '10000000000',
        priceMicros: '20000000',
      } as const
      const expectedSide = side === 'long' ? OrderSide.Buy : OrderSide.Sell

      const incumbentBefore = Result.getOrThrow(planTargets(makePlannerFixture({ ...base, observedAt: beforeNoon })))
      const incumbentAtNoon = Result.getOrThrow(planTargets(makePlannerFixture({ ...base, observedAt: atNoon })))
      const controlBefore = Result.getOrThrow(
        planTargets(
          makePlannerFixture({ ...base, observedAt: beforeNoon, entrySizingControl: frozenTwoSessionPilotControl }),
        ),
      )
      const controlAtNoon = Result.getOrThrow(
        planTargets(
          makePlannerFixture({ ...base, observedAt: atNoon, entrySizingControl: frozenTwoSessionPilotControl }),
        ),
      )
      const allDayCapWeight = side === 'long' ? 0.2 * 0.845829 : -0.2 * 0.845829
      const allDayBefore = Result.getOrThrow(
        planTargets(makePlannerFixture({ ...base, targetWeight: allDayCapWeight, observedAt: beforeNoon })),
      )
      const allDayAtNoon = Result.getOrThrow(
        planTargets(makePlannerFixture({ ...base, targetWeight: allDayCapWeight, observedAt: atNoon })),
      )

      expect(incumbentBefore.intentTargets[0]?.quantityAtoms).toBe((100n * quantityScale).toString())
      expect(incumbentAtNoon.intentTargets[0]?.quantityAtoms).toBe((100n * quantityScale).toString())

      expect(controlBefore.intentTargets[0]).toMatchObject({
        side: expectedSide,
        quantityAtoms: (100n * quantityScale).toString(),
        createdAt: beforeNoon,
      })
      expect(controlAtNoon.intentTargets[0]).toMatchObject({
        side: expectedSide,
        quantityAtoms: (84n * quantityScale).toString(),
        createdAt: atNoon,
      })
      expect(controlAtNoon.targets[0]?.referencePriceMicros).toBe(incumbentAtNoon.targets[0]?.referencePriceMicros)
      expect(controlAtNoon.targets[0]?.targetWeight).toBe(incumbentAtNoon.targets[0]?.targetWeight)

      // Distinct from an all-day 0.845829 weight cap which yields 84/84.
      expect(allDayBefore.intentTargets[0]?.quantityAtoms).toBe((84n * quantityScale).toString())
      expect(allDayAtNoon.intentTargets[0]?.quantityAtoms).toBe((84n * quantityScale).toString())
    }
  })

  test('scales post-cap incumbent order quantity for liquidity-capped entries and preserves unexecutable blocks', () => {
    const atNoon = '2026-12-07T17:00:00.000Z'
    // Desired 200 shares capped to 100 by maximumBuyQuantityAtoms / maximumSellQuantityAtoms -> incumbent 100 -> control 84.
    const cappedLong = Result.getOrThrow(
      planTargets(
        makePlannerFixture({
          observedAt: atNoon,
          allocationCapitalMicros: '20000000000',
          targetWeight: 0.2,
          priceMicros: '20000000',
          maximumBuyQuantityAtoms: (100n * quantityScale).toString(),
          entrySizingControl: frozenTwoSessionPilotControl,
        }),
      ),
    )
    const cappedShort = Result.getOrThrow(
      planTargets(
        makePlannerFixture({
          observedAt: atNoon,
          allocationCapitalMicros: '20000000000',
          targetWeight: -0.2,
          priceMicros: '20000000',
          shortEligible: true,
          maximumSellQuantityAtoms: (100n * quantityScale).toString(),
          entrySizingControl: frozenTwoSessionPilotControl,
        }),
      ),
    )
    expect(cappedLong.intentTargets[0]?.quantityAtoms).toBe((84n * quantityScale).toString())
    expect(cappedShort.intentTargets[0]?.quantityAtoms).toBe((84n * quantityScale).toString())

    // Zero displayed short capacity remains BLOCKED (INSUFFICIENT_SELL_LIQUIDITY), not silently turned into NO_TRADE.
    const unexecutableShort = Result.getOrThrow(
      planTargets(
        makePlannerFixture({
          observedAt: atNoon,
          allocationCapitalMicros: '100000000',
          targetWeight: -0.2,
          priceMicros: '20000000',
          shortEligible: true,
          maximumSellQuantityAtoms: '0',
          entrySizingControl: frozenTwoSessionPilotControl,
        }),
      ),
    )
    expect(unexecutableShort).toMatchObject({
      status: TargetPlanStatus.Blocked,
      reason: TargetPlanReason.InsufficientSellLiquidity,
      intentTargets: [],
    })
  })

  test('refuses unfundable 1-share entries cleanly as NO_TRADE and follows fractional lot increment for crypto', () => {
    const atNoon = '2026-12-07T17:00:00.000Z'
    const singleShareLong = Result.getOrThrow(
      planTargets(
        makePlannerFixture({
          observedAt: atNoon,
          allocationCapitalMicros: '100000000',
          targetWeight: 0.2,
          priceMicros: '20000000',
          entrySizingControl: frozenTwoSessionPilotControl,
        }),
      ),
    )
    const singleShareShort = Result.getOrThrow(
      planTargets(
        makePlannerFixture({
          observedAt: atNoon,
          allocationCapitalMicros: '100000000',
          targetWeight: -0.2,
          priceMicros: '20000000',
          shortEligible: true,
          entrySizingControl: frozenTwoSessionPilotControl,
        }),
      ),
    )
    expect(singleShareLong).toMatchObject({
      status: TargetPlanStatus.NoTrade,
      reason: TargetPlanReason.TargetsSatisfied,
      intentTargets: [],
    })
    expect(singleShareShort).toMatchObject({
      status: TargetPlanStatus.NoTrade,
      reason: TargetPlanReason.TargetsSatisfied,
      intentTargets: [],
    })

    // Crypto uses its declared fractional quantity increment (0.001 BTC -> 0.845 BTC).
    const cryptoBefore = Result.getOrThrow(
      planTargets(
        makePlannerFixture({
          observedAt: '2026-12-07T16:59:59.999Z',
          symbol: 'BTC/USD',
          allocationCapitalMicros: '500000000000',
          equityMicros: '500000000000',
          targetWeight: 0.2,
          priceMicros: '100000000000',
          quantityIncrementAtoms: '1000000',
          entrySizingControl: frozenTwoSessionPilotControl,
        }),
      ),
    )
    const cryptoAtNoon = Result.getOrThrow(
      planTargets(
        makePlannerFixture({
          observedAt: atNoon,
          symbol: 'BTC/USD',
          allocationCapitalMicros: '500000000000',
          equityMicros: '500000000000',
          targetWeight: 0.2,
          priceMicros: '100000000000',
          quantityIncrementAtoms: '1000000',
          entrySizingControl: frozenTwoSessionPilotControl,
        }),
      ),
    )
    expect(cryptoBefore.intentTargets[0]?.quantityAtoms).toBe('1000000000')
    expect(cryptoAtNoon.intentTargets[0]?.quantityAtoms).toBe('845000000')

    // Scaled buy falling below minimumBuyNotionalMicros is blocked conservatively.
    const subMinimumBuy = Result.getOrThrow(
      planTargets(
        makePlannerFixture({
          observedAt: atNoon,
          symbol: 'BTC/USD',
          allocationCapitalMicros: '5000000',
          equityMicros: '5000000',
          targetWeight: 0.2,
          priceMicros: '1000000',
          quantityIncrementAtoms: '1000000',
          minimumBuyNotionalMicros: '1000000',
          entrySizingControl: frozenTwoSessionPilotControl,
        }),
      ),
    )
    expect(subMinimumBuy).toMatchObject({
      status: TargetPlanStatus.Blocked,
      reason: TargetPlanReason.BelowMinimumBuyNotional,
      intentTargets: [],
    })
  })

  test('rejects entrySizingControl on forced closes, live accounts, non-Jev strategies, and held positions', () => {
    const atNoon = '2026-12-07T17:00:00.000Z'
    const heldPosition: Position = {
      schemaVersion: 'bayn.position.v2',
      accountId: replayAccountId,
      symbol: 'AAPL',
      quantityAtoms: (100n * quantityScale).toString(),
      averageEntryPriceMicros: '20000000',
      costBasisMicros: '2000000000',
      marketPriceMicros: '20000000',
      marketValueMicros: '2000000000',
      unrealizedPnlMicros: '0',
      observedAt: new Date(Date.parse(atNoon) - 10_000).toISOString(),
    }
    const invalidInputs: readonly TargetPlannerInput[] = [
      makePlannerFixture({
        observedAt: atNoon,
        accountId: 'paper-account-1',
        entrySizingControl: frozenTwoSessionPilotControl,
      }),
      makePlannerFixture({
        observedAt: atNoon,
        strategyName: 'intraday-momentum',
        entrySizingControl: frozenTwoSessionPilotControl,
      }),
      makePlannerFixture({
        observedAt: atNoon,
        executionPurpose: 'forced-close',
        targetWeight: 0,
        positions: [heldPosition],
        maximumBuyQuantityAtoms: '0',
        maximumSellQuantityAtoms: heldPosition.quantityAtoms,
        entrySizingControl: frozenTwoSessionPilotControl,
      }),
      makePlannerFixture({
        observedAt: atNoon,
        executionPurpose: 'disjoint-entry',
        entrySizingControl: frozenTwoSessionPilotControl,
      }),
      makePlannerFixture({
        observedAt: atNoon,
        positions: [heldPosition],
        entrySizingControl: frozenTwoSessionPilotControl,
      }),
    ]
    for (const invalid of invalidInputs) {
      expect(Result.isFailure(planTargets(invalid))).toBe(true)
    }

    // Ordinary forced-close exits at noon+ close full long and short positions with zero rescaling.
    for (const heldAtoms of [84n * quantityScale, -84n * quantityScale]) {
      const closePosition: Position = {
        ...heldPosition,
        quantityAtoms: heldAtoms.toString(),
        costBasisMicros: ((heldAtoms * 20_000_000n) / quantityScale).toString(),
        marketValueMicros: ((heldAtoms * 20_000_000n) / quantityScale).toString(),
      }
      const closePlan = Result.getOrThrow(
        planTargets(
          makePlannerFixture({
            observedAt: atNoon,
            executionPurpose: 'forced-close',
            targetWeight: 0,
            positions: [closePosition],
            maximumBuyQuantityAtoms: heldAtoms < 0n ? (-heldAtoms).toString() : '0',
            maximumSellQuantityAtoms: heldAtoms > 0n ? heldAtoms.toString() : '0',
          }),
        ),
      )
      expect(closePlan.status).toBe(TargetPlanStatus.Planned)
      expect(closePlan.intentTargets[0]).toMatchObject({
        side: heldAtoms > 0n ? OrderSide.Sell : OrderSide.Buy,
        quantityAtoms: (84n * quantityScale).toString(),
        createdAt: atNoon,
      })
    }
    expect(
      Result.getOrThrow(makeClosingDecisionPlan({ strategyName: 'jev', executionSessionDate: '2026-12-07' }, ['AAPL']))
        .targetWeights,
    ).toEqual({ AAPL: 0 })
  })

  test.each(['long', 'short'] as const)(
    'native %s replay execution decision preserves inference, limit price, protection, risk approval, signed timestamps, and live isolation',
    async (side) => {
      const beforeNoon = '2026-12-07T16:59:59.999Z'
      const atNoon = '2026-12-07T17:00:00.000Z'

      const beforeBase = await Effect.runPromise(makeSimulatedNativeJevEntryBase({ observedAt: beforeNoon, side }))
      const noonBase = await Effect.runPromise(makeSimulatedNativeJevEntryBase({ observedAt: atNoon, side }))
      const incumbentBefore = await Effect.runPromise(buildEntryDocumentFromBase(beforeBase))
      const controlBefore = await Effect.runPromise(
        buildEntryDocumentFromBase(beforeBase, frozenTwoSessionPilotControl),
      )
      const incumbentAtNoon = await Effect.runPromise(buildEntryDocumentFromBase(noonBase))
      const controlAtNoon = await Effect.runPromise(buildEntryDocumentFromBase(noonBase, frozenTwoSessionPilotControl))

      for (const built of [incumbentBefore, controlBefore, incumbentAtNoon, controlAtNoon]) {
        expect(Result.isSuccess(Schema.decodeUnknownResult(ExecutionDecisionDocumentSchema)(built.document))).toBe(true)
        expect(built.document.dispatchable).toBe(true)
        expect(built.document.deltaRisk).toHaveLength(1)
      }

      // 1ms before noon ET: exact incumbent share count, identical limit price, identical strategy decision & protection.
      expect(controlBefore.document.bindings.strategyDecisionHash).toBe(
        incumbentBefore.document.bindings.strategyDecisionHash,
      )
      expect(controlBefore.document.targetPlan.intentTargets[0]?.quantityAtoms).toBe(
        incumbentBefore.document.targetPlan.intentTargets[0]?.quantityAtoms,
      )
      expect(controlBefore.document.deltaRisk[0]?.limitPriceMicros).toBe(
        incumbentBefore.document.deltaRisk[0]?.limitPriceMicros,
      )
      expect(controlBefore.document.createdAt).toBe(beforeNoon)

      // Exact noon ET inclusive: identical JEV v44 inference, identical order limit price, identical protection levels,
      // original signed timestamp preserved, and quantity conservatively floored at 845829 ppm before risk evaluation.
      const incumbentNoonQty = BigInt(incumbentAtNoon.document.targetPlan.intentTargets[0]?.quantityAtoms ?? '0')
      const controlNoonQty = BigInt(controlAtNoon.document.targetPlan.intentTargets[0]?.quantityAtoms ?? '0')
      const expectedNoonQty = scaleReplayEntryQuantityAtoms(incumbentNoonQty, quantityScale, 845_829)
      expect(incumbentNoonQty).toBeGreaterThan(0n)
      expect(expectedNoonQty).toBeGreaterThan(0n)
      expect(expectedNoonQty).toBeLessThan(incumbentNoonQty)
      expect(controlNoonQty).toBe(expectedNoonQty)
      expect(controlAtNoon.document.bindings.strategyDecisionHash).toBe(
        incumbentAtNoon.document.bindings.strategyDecisionHash,
      )
      expect(controlAtNoon.document.deltaRisk[0]?.limitPriceMicros).toBe(
        incumbentAtNoon.document.deltaRisk[0]?.limitPriceMicros,
      )
      expect(controlAtNoon.document.deltaRisk[0]?.protection).toEqual(incumbentAtNoon.document.deltaRisk[0]?.protection)
      expect(controlAtNoon.document.deltaRisk[0]?.protection?._tag).toBe(
        side === 'long' ? 'Bracket' : 'EquityShortBracket',
      )
      expect(controlAtNoon.document.createdAt).toBe(atNoon)
      expect(controlAtNoon.document.targetPlan.intentTargets[0]?.createdAt).toBe(atNoon)
      expect(controlAtNoon.document.deltaRisk[0]?.evaluation.input.evaluatedAt).toBe(atNoon)

      // Tampering with persisted entrySizingControl fails ExecutionDecisionDocumentSchema contract verification.
      const { contentHash: _hash, ...material } = controlAtNoon.document
      const tamperedMaterial = {
        ...material,
        plannerInput:
          material.plannerInput === undefined
            ? undefined
            : {
                ...material.plannerInput,
                entrySizingControl: {
                  ...frozenTwoSessionPilotControl,
                  sessions: frozenTwoSessionPilotControl.sessions.map((rule) => ({ ...rule, scalePpm: 900_000 })),
                },
              },
      }
      expect(
        Result.isFailure(
          Schema.decodeUnknownResult(ExecutionDecisionDocumentSchema)({
            ...tamperedMaterial,
            contentHash: Result.getOrThrow(canonicalHashV1Result(tamperedMaterial)),
          }),
        ),
      ).toBe(true)

      // Live (non-simulated v3 binding / non-replay account) decisions cannot bind entrySizingControl.
      const liveBase = await Effect.runPromise(
        makeSimulatedNativeJevEntryBase({ observedAt: atNoon, side, simulated: false }),
      )
      const liveAttempt = await Effect.runPromise(
        buildEntryDocumentFromBase(liveBase, frozenTwoSessionPilotControl).pipe(Effect.result),
      )
      expect(Result.isFailure(liveAttempt)).toBe(true)

      // prepareObservePlanner wires entrySizingControl into plannerInput only when supplied.
      const provenance = Result.getOrThrow(
        makeRuntimeProvenanceResult({
          sourceRevision: hash('e'),
          image: { repository: 'ghcr.io/proompteng/bayn', digest: `sha256:${hash('f')}` },
          strategy: {
            name: 'jev',
            behaviorHash: jevBehaviorHash,
            parameterHash: Result.getOrThrow(canonicalHashV1Result(noonBase.native.protocol)),
            parameterSchemaVersion: noonBase.native.protocol.schemaVersion,
          },
        }),
      )
      const broker = noonBase.observation.payload.portfolio.brokerState
      const cycle = {
        ...makeInitialCycle(noonBase.native.draft, noonBase.observation.payload.observedAt),
        state: CycleState.Active,
      }
      const policy = Schema.decodeUnknownSync(PolicySchema)({
        schemaVersion: 'bayn.execution-risk-policy.v4',
        accountId: noonBase.accountId,
        brokerMode: BrokerMode.Execution,
        allowedSymbols: noonBase.native.protocol.candidateSymbols,
        allowedOrderTypes: [OrderType.Limit],
        allowedTimeInForce: [TimeInForce.Day, TimeInForce.ImmediateOrCancel],
        maxOrderNotionalMicros: '100000000000',
        maxSymbolExposureMicros: '100000000000',
        maxGrossExposureMicros: '100000000000',
        maxNetExposureMicros: '100000000000',
        maxDailyTradedNotionalMicros: '200000000000',
        maxDailyLossMicros: '1000000000',
        maxDrawdownMicros: '1000000000',
        maxIntentAgeMs: 120_000,
        maxBrokerStateAgeMs: 120_000,
        maxMarketDataAgeMs: 120_000,
        maxAdverseSlippageBps: 100,
        maxOpenOrders: 5,
        decisionTtlMs: 120_000,
      })
      const prepared = Result.getOrThrow(
        prepareObservePlanner(
          {
            authorityGenerationHash: noonBase.observation.payload.authorityGenerationHash,
            cycle,
            executionModel: noonBase.native.protocol.executionModel,
            policy,
            reconcile: Effect.die('unused'),
            strategy: makeJevStrategyRuntime(noonBase.native.protocol, provenance),
          },
          {
            evaluatedAt: atNoon,
            reconciliation: {
              report: {
                reconciliation: broker.reconciliation,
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
              brokerState: broker,
              riskContext: {
                tradingDate: '2026-12-07',
                authority: null,
                authorityObservedAt: null,
                unknownMutationCount: 0,
                dailyTradedNotionalMicros: '0',
                dayStartEquityMicros: broker.account.equityMicros,
                peakEquityMicros: broker.account.equityMicros,
              },
            },
          },
          { ...noonBase.compiled, signalDate: '2026-12-07' },
          {
            allocationCapitalMicros: broker.account.equityMicros,
            targetWeights: noonBase.compiled.planningTargetWeights,
            entrySizingControl: frozenTwoSessionPilotControl,
          },
        ),
      )
      expect(prepared.plannerInput.entrySizingControl).toEqual(frozenTwoSessionPilotControl)
      expect(Result.getOrThrow(planTargets(prepared.plannerInput)).intentTargets[0]?.quantityAtoms).toBe(
        expectedNoonQty.toString(),
      )
    },
    30_000,
  )

  test('observe shadow decisions reject replay entrySizingControl and 1-share floored noon entries emit valid NO_TRADE execution documents', async () => {
    const atNoon = '2026-12-07T17:00:00.000Z'
    const noonBase = await Effect.runPromise(makeSimulatedNativeJevEntryBase({ observedAt: atNoon, side: 'long' }))
    const { accountId, native, decisionSnapshot, observation, decision, compiled } = noonBase
    const broker = observation.payload.portfolio.brokerState
    const cycle = {
      ...makeInitialCycle(native.draft, observation.payload.observedAt),
      state: CycleState.Active,
    }
    const observePolicy = Schema.decodeUnknownSync(PolicySchema)({
      schemaVersion: 'bayn.execution-risk-policy.v4',
      accountId,
      brokerMode: BrokerMode.Execution,
      allowedSymbols: native.protocol.candidateSymbols,
      allowedOrderTypes: [OrderType.Limit],
      allowedTimeInForce: [TimeInForce.Day, TimeInForce.ImmediateOrCancel],
      maxOrderNotionalMicros: '100000000000',
      maxSymbolExposureMicros: '100000000000',
      maxGrossExposureMicros: '100000000000',
      maxNetExposureMicros: '100000000000',
      maxDailyTradedNotionalMicros: '200000000000',
      maxDailyLossMicros: '1000000000',
      maxDrawdownMicros: '1000000000',
      maxIntentAgeMs: 120_000,
      maxBrokerStateAgeMs: 120_000,
      maxMarketDataAgeMs: 120_000,
      maxAdverseSlippageBps: 100,
      maxOpenOrders: 5,
      decisionTtlMs: 120_000,
    })
    const market = compiled.executionMarketData
    const priceMaterial = {
      schemaVersion: intradaySnapshotReferencePricesSchemaVersion,
      signalDate: decisionSnapshot.manifest.sessionDate,
      observedAt: market.observedAt,
      snapshotId: market.snapshotId,
      snapshotContentHash: market.contentHash,
      priceReference: 'verified-adverse-quote-boundary' as const,
      priceMicros: compiled.priceMicros,
      bidPriceMicros: compiled.bidPriceMicros,
      askPriceMicros: compiled.askPriceMicros,
    }
    const observePlannerInput: QuoteBoundTargetPlannerInput = {
      schemaVersion: quoteBoundTargetPlannerInputSchemaVersion,
      strategyName: 'jev',
      cycleId: cycle.identity.cycleId,
      decisionHash: Result.getOrThrow(canonicalHashV1Result(decision)),
      policyHash: Result.getOrThrow(canonicalHashV1Result(observePolicy)),
      accountId,
      signalDate: decisionSnapshot.manifest.sessionDate,
      targetWeights: compiled.planningTargetWeights,
      referencePrices: { ...priceMaterial, contentHash: Result.getOrThrow(canonicalHashV1Result(priceMaterial)) },
      brokerState: broker,
      precision: { ...native.protocol.executionModel.precision, quantityIncrementAtoms: '1' },
      allocationCapitalMicros: broker.account.equityMicros,
      executionTerms: {
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        priceReference: 'verified-adverse-quote-boundary',
        snapshotId: market.snapshotId,
        snapshotContentHash: market.contentHash,
        maximumBuyQuantityAtoms: compiled.maximumBuyQuantityAtoms,
        maximumSellQuantityAtoms: compiled.maximumSellQuantityAtoms,
      },
      entrySizingControl: frozenTwoSessionPilotControl,
      maximumInputAgeMs: 120_000,
      submissionCutoffAt: cycle.window.submissionCutoffAt,
      observedAt: atNoon,
    }
    const observePlan = Result.getOrThrow(planTargets(observePlannerInput))
    const observeSession = Result.getOrThrow(
      bindCycleExecutionSession({
        cycle,
        executionSessionDate: decisionSnapshot.manifest.sessionDate,
        planningBrokerState: { observedAt: broker.account.observedAt, contentHash: broker.reconciliation.observedHash },
        calendar: decisionSnapshot.manifest.calendar,
        executionModel: native.protocol.executionModel,
      }),
    )
    const observeRiskInputs = observePlan.intentTargets.map((target) => {
      const planned = observePlan.targets.find((item) => item.symbol === target.symbol)!
      const pricing = Result.getOrThrow(
        deriveExecutionIntentPricing({
          ...target,
          quantityAtoms: BigInt(target.quantityAtoms),
          referencePriceMicros: BigInt(planned.referencePriceMicros),
          limitSlippageBps: 0n,
        }),
      )
      return {
        symbol: target.symbol,
        notionalLimitMicros: pricing.notionalLimitMicros.toString(),
        limitPriceMicros: pricing.expectedExecutionPriceMicros.toString(),
        state: Schema.decodeUnknownSync(StateSchema)({
          schemaVersion: 'bayn.paper-risk-state.v2',
          brokerMode: BrokerMode.Execution,
          ...broker,
          authority: {
            schemaVersion: 'bayn.paper-authority.v1',
            generationHash: observation.payload.authorityGenerationHash,
            maximum: Authority.Observe,
            effective: Authority.Observe,
            kill: KillState.Clear,
            version: 1,
            updatedAt: atNoon,
          },
          authorityObservedAt: atNoon,
          unknownMutationCount: 0,
          dailyTradedNotionalMicros: '0',
          dayStartEquityMicros: broker.account.equityMicros,
          peakEquityMicros: broker.account.equityMicros,
          marketDataSymbol: target.symbol,
          marketDataHash: market.contentHash,
          executionMarketDataHash: market.contentHash,
          referencePriceMicros: planned.referencePriceMicros,
          expectedExecutionPriceMicros: pricing.expectedExecutionPriceMicros.toString(),
          marketDataObservedAt: market.observedAt,
          entryQuote: compiled.entryQuotes[target.symbol],
          executionSession: observeSession,
          reservedBuyingPowerMicros: '0',
          evaluatedAt: atNoon,
        }),
      }
    })
    const { entrySizingControl: _omitControl, ...observeWithoutControlInput } = observePlannerInput
    const observeWithoutControlPlan = Result.getOrThrow(planTargets(observeWithoutControlInput))
    const observeWithoutControlRiskInputs = observeWithoutControlPlan.intentTargets.map((target) => {
      const planned = observeWithoutControlPlan.targets.find((item) => item.symbol === target.symbol)!
      const pricing = Result.getOrThrow(
        deriveExecutionIntentPricing({
          ...target,
          quantityAtoms: BigInt(target.quantityAtoms),
          referencePriceMicros: BigInt(planned.referencePriceMicros),
          limitSlippageBps: 0n,
        }),
      )
      return {
        symbol: target.symbol,
        notionalLimitMicros: pricing.notionalLimitMicros.toString(),
        limitPriceMicros: pricing.expectedExecutionPriceMicros.toString(),
        state: Schema.decodeUnknownSync(StateSchema)({
          schemaVersion: 'bayn.paper-risk-state.v2',
          brokerMode: BrokerMode.Execution,
          ...broker,
          authority: {
            schemaVersion: 'bayn.paper-authority.v1',
            generationHash: observation.payload.authorityGenerationHash,
            maximum: Authority.Observe,
            effective: Authority.Observe,
            kill: KillState.Clear,
            version: 1,
            updatedAt: atNoon,
          },
          authorityObservedAt: atNoon,
          unknownMutationCount: 0,
          dailyTradedNotionalMicros: '0',
          dayStartEquityMicros: broker.account.equityMicros,
          peakEquityMicros: broker.account.equityMicros,
          marketDataSymbol: target.symbol,
          marketDataHash: market.contentHash,
          executionMarketDataHash: market.contentHash,
          referencePriceMicros: planned.referencePriceMicros,
          expectedExecutionPriceMicros: pricing.expectedExecutionPriceMicros.toString(),
          marketDataObservedAt: market.observedAt,
          entryQuote: compiled.entryQuotes[target.symbol],
          executionSession: observeSession,
          reservedBuyingPowerMicros: '0',
          evaluatedAt: atNoon,
        }),
      }
    })
    const observeWithoutControl = await Effect.runPromise(
      constructObserveShadowDecision({
        cycle,
        snapshot: {
          snapshotId: decisionSnapshot.manifest.snapshotId,
          contentHash: decisionSnapshot.manifest.contentHash,
          finalizedAt: decisionSnapshot.manifest.observedAt,
        },
        compiledDecision: decision,
        ...(compiled.decisionMarketData === undefined ? {} : { decisionMarketData: compiled.decisionMarketData }),
        executionMarketData: market,
        plannerInput: observeWithoutControlInput,
        targetPlan: observeWithoutControlPlan,
        policy: observePolicy,
        riskInputs: observeWithoutControlRiskInputs,
      }).pipe(Effect.result),
    )
    expect(Result.isSuccess(observeWithoutControl)).toBe(true)

    const observeAttempt = await Effect.runPromise(
      constructObserveShadowDecision({
        cycle,
        snapshot: {
          snapshotId: decisionSnapshot.manifest.snapshotId,
          contentHash: decisionSnapshot.manifest.contentHash,
          finalizedAt: decisionSnapshot.manifest.observedAt,
        },
        compiledDecision: decision,
        ...(compiled.decisionMarketData === undefined ? {} : { decisionMarketData: compiled.decisionMarketData }),
        executionMarketData: market,
        plannerInput: observePlannerInput,
        targetPlan: observePlan,
        policy: observePolicy,
        riskInputs: observeRiskInputs,
      }).pipe(Effect.result),
    )
    expect(Result.isFailure(observeAttempt)).toBe(true)

    // A 1-share incumbent entry floored to 0 shares at noon produces a valid NO_TRADE ExecutionDecisionDocument.
    const priceMicros = BigInt(compiled.priceMicros['AAPL']!)
    const targetWeightUnits = BigInt(Math.round(Math.abs(compiled.planningTargetWeights['AAPL']!) * 1_000_000_000_000))
    const oneShareAllocationMicros = (
      (priceMicros * 1_000_000_000_000n + targetWeightUnits - 1n) /
      targetWeightUnits
    ).toString()
    const execPolicy = Schema.decodeUnknownSync(PolicySchema)({
      schemaVersion: 'bayn.execution-risk-policy.v4',
      accountId,
      brokerMode: BrokerMode.Execution,
      allowedSymbols: native.protocol.candidateSymbols,
      allowedOrderTypes: [OrderType.Limit],
      allowedTimeInForce: [TimeInForce.Day, TimeInForce.ImmediateOrCancel],
      maxOrderNotionalMicros: '100000000000',
      maxSymbolExposureMicros: '100000000000',
      maxGrossExposureMicros: '100000000000',
      maxNetExposureMicros: '100000000000',
      maxDailyTradedNotionalMicros: '200000000000',
      maxDailyLossMicros: '1000000000',
      maxDrawdownMicros: '1000000000',
      maxIntentAgeMs: 120_000,
      maxBrokerStateAgeMs: 120_000,
      maxMarketDataAgeMs: 120_000,
      maxAdverseSlippageBps: 100,
      maxOpenOrders: 5,
      decisionTtlMs: 120_000,
    })
    const oneShareIncumbentInput: QuoteBoundTargetPlannerInput = {
      ...observeWithoutControlInput,
      policyHash: Result.getOrThrow(canonicalHashV1Result(execPolicy)),
      allocationCapitalMicros: oneShareAllocationMicros,
    }
    const oneSharePlannerInput: QuoteBoundTargetPlannerInput = {
      ...oneShareIncumbentInput,
      entrySizingControl: frozenTwoSessionPilotControl,
    }
    const oneShareIncumbentPlan = Result.getOrThrow(planTargets(oneShareIncumbentInput))
    expect(oneShareIncumbentPlan.status).toBe(TargetPlanStatus.Planned)
    expect(oneShareIncumbentPlan.intentTargets[0]?.quantityAtoms).toBe(quantityScale.toString())

    const oneShareNoTradePlan = Result.getOrThrow(planTargets(oneSharePlannerInput))
    expect(oneShareNoTradePlan).toMatchObject({
      status: TargetPlanStatus.NoTrade,
      reason: TargetPlanReason.TargetsSatisfied,
      intentTargets: [],
    })
    const noTradeDocument = await Effect.runPromise(
      constructExecutionDecision({
        cycle,
        snapshot: {
          snapshotId: decisionSnapshot.manifest.snapshotId,
          contentHash: decisionSnapshot.manifest.contentHash,
          finalizedAt: decisionSnapshot.manifest.observedAt,
        },
        compiledDecision: decision,
        ...(compiled.decisionMarketData === undefined ? {} : { decisionMarketData: compiled.decisionMarketData }),
        ...(compiled.executionMarketDataRows === undefined
          ? {}
          : { executionMarketDataRows: compiled.executionMarketDataRows }),
        executionMarketData: market,
        plannerInput: oneSharePlannerInput,
        targetPlan: oneShareNoTradePlan,
        policy: execPolicy,
        riskInputs: [],
        entryLimitSlippageBps: 5,
        authorityGenerationHash: observation.payload.authorityGenerationHash,
        executionSession: observeSession,
        riskContext: {
          authority: {
            schemaVersion: 'bayn.paper-authority.v1',
            generationHash: observation.payload.authorityGenerationHash,
            maximum: Authority.Execution,
            effective: Authority.Execution,
            kill: KillState.Clear,
            version: 1,
            updatedAt: atNoon,
          },
          authorityObservedAt: atNoon,
          unknownMutationCount: 0,
          dailyTradedNotionalMicros: '0',
          dayStartEquityMicros: broker.account.equityMicros,
          peakEquityMicros: broker.account.equityMicros,
        },
      }),
    )
    expect(Result.isSuccess(Schema.decodeUnknownResult(ExecutionDecisionDocumentSchema)(noTradeDocument))).toBe(true)
    expect(noTradeDocument).toMatchObject({
      dispatchable: true,
      orderedIntentIds: [],
      deltaRisk: [],
      targetPlan: { status: TargetPlanStatus.NoTrade, reason: TargetPlanReason.TargetsSatisfied, intentTargets: [] },
      plannerInput: { entrySizingControl: frozenTwoSessionPilotControl },
    })
  }, 30_000)
})
