import { zstdDecompressSync } from 'node:zlib'
import { describe, expect, test } from 'bun:test'
import { Effect, Layer, Logger, Option, Redacted, Result, Schema, Clock } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'

import { canonicalHashV1Result } from '../../hash'
import { BrokerRead, MarketCalendarObservationSchema } from '../../broker/alpaca/model'
import { BrokerEnvironment } from '../../broker/identity'
import type { FeatureFlagsRuntimeConfig } from '../../config/model'
import { CycleState } from '../../cycle/model'
import { makeInitialCycle } from '../../cycle/store/decisions'
import { DecisionConstruction } from '../../decision-construction'
import { Authority, KillState, RiskOutcome } from '../../execution/contracts'
import { legacyAuthorityStateSchemaVersion } from '../../execution/legacy-wire'
import { makeV7PaperExecutionRiskPolicy, strategyExecutionRiskPolicy } from '../../execution/risk-policy'
import {
  BAYN_FEATURE_FLAG_CATALOG,
  BAYN_XENON_OBSERVED_RANKING_FLAG_KEY,
  BAYN_XENON_TRIPLE_RISK_FLAG_KEY,
  defaultBaynFeatureFlags,
  entryFeatureFlagsVersion,
} from '../../feature-flags/catalog'
import { BaynFeatureFlagsLive, BaynFeatureFlagsService } from '../../feature-flags/service'
import type { FliptFetch } from '../../feature-flags/client'
import {
  JevBatchStore,
  retainJevBatchPreparation,
  retainedJevBatchPreparation,
  type JevBatchEvidence,
} from '../../jev/batch-evaluation'
import { JevClientLive } from '../../jev/client'
import { entryInferenceFixtureLayer } from '../../jev/entry-inference.test-support'
import { JevEvaluationStore, makeJevDispatch } from '../../jev/evaluation'
import { JevInferenceWorkStore } from '../../jev/inference-work'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from '../../jev/native.test-support'
import { restoreJevObservation } from '../../jev/observation'
import { JevPurpose } from '../../jev/portfolio'
import {
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
  candidateJevProtocolV60OrderFlowDocument,
  candidateJevProtocolV61Document,
  v60OrderFlowEquityPolicyHash,
  v61EquityPolicyHash,
  type JevProtocol,
} from '../../jev/protocol'
import { jevPricingQuery } from '../../jev/runtime'
import { makeV59Response, v59SessionFixture } from '../../jev/v59-xenon-cutover.test-support'
import type { V59XenonJevRequest } from '../../jev/v59-xenon-jev-questions'
import { evaluateXenonPlanWithFullBasket } from '../../jev/xenon-signals'
import { IntradaySnapshotPurpose, type IntradaySnapshotQuery } from '../../market-data/intraday/model'
import { XenonHistorySource } from '../../market-data/intraday/xenon-history'
import { regularEquitySessions } from '../../market-hours'
import { quantityScale } from '../../quantity'
import type { Policy } from '../../risk'
import type { ReconciliationPassResult } from '../../reconciler'
import { reconciledStateHash } from '../../reconciliation/broker-model'
import { constructExecutionDecision, constructObserveShadowDecision } from '../../shadow-decision'
import {
  decodeExecutionDecisionDocument,
  decodeRegisteredJevExecutionDecisionDocument,
  type ExecutionDecisionDocument,
} from '../../shadow-decision-contract'
import { makeJevStrategyRuntime } from '../../strategy'
import { makeIntradayMomentumTestSnapshot } from '../../strategy/intraday-momentum/test-support'
import { shortEntryBrokerReads } from '../../testing/entry-broker-reads.test-support'
import { provenance } from '../../testing/runtime-fixtures'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../../testing/streaming-market-fixture'
import { CandidateObservationStore } from '../candidate-observation'
import { observeNativeEntry } from '../entry-observation'
import {
  compileObserveStrategyDecision,
  prepareExecutionSessionBinding,
  prepareObserveDecisionReads,
  readObserveDecisionFacts,
} from './entry-observation'
import { buildCompiledCycleDecision } from './planning'

const PAPER_ACCOUNT_EQUITY_MICROS = '93005280000' // $93,005.28
const PAPER_ACCOUNT_BP_MICROS = '372021120000' // 4x DTBP (~$372k)
const FLIPT_BASE_URL = 'http://flipt.test:8013'
const FLIPT_ENDPOINT = `${FLIPT_BASE_URL}/evaluate/v1/boolean`

const fliptConfig: FeatureFlagsRuntimeConfig = Object.freeze({
  enabled: true,
  url: FLIPT_BASE_URL,
  timeoutMs: 250,
  namespaceKey: 'default',
  entityId: 'bayn',
  cacheTtlMs: 0,
})

interface ControlledFliptTransport {
  readonly transport: FliptFetch
  readonly calls: string[]
  setTripleRisk: (enabled: boolean) => void
  setObservedRanking: (enabled: boolean) => void
  setHttpStatus: (status: number | undefined, flagKey?: string) => void
  setMalformedFlag: (flagKey: string | undefined) => void
  setNetworkErrorFlag: (flagKey: string | undefined) => void
}

const makeControlledFliptTransport = (
  initialTripleRisk: boolean,
  initialObservedRanking = false,
): ControlledFliptTransport => {
  let tripleRisk = initialTripleRisk
  let observedRanking = initialObservedRanking
  let forcedStatus: number | undefined
  let forcedStatusFlag: string | undefined
  let malformedFlag: string | undefined
  let networkErrorFlag: string | undefined
  const calls: string[] = []
  const transport: FliptFetch = async (input, init) => {
    expect(input).toBe(FLIPT_ENDPOINT)
    expect(init.method).toBe('POST')
    const body = JSON.parse(String(init.body)) as {
      readonly namespaceKey: string
      readonly flagKey: string
      readonly entityId: string
      readonly context: Record<string, unknown>
    }
    expect(body.namespaceKey).toBe('default')
    expect(body.entityId).toBe('bayn')
    calls.push(body.flagKey)
    if (networkErrorFlag !== undefined && body.flagKey === networkErrorFlag) {
      throw new TypeError('connect ECONNREFUSED')
    }
    if (forcedStatus !== undefined && (forcedStatusFlag === undefined || body.flagKey === forcedStatusFlag)) {
      return new Response('flipt error', { status: forcedStatus })
    }
    if (malformedFlag !== undefined && body.flagKey === malformedFlag) {
      return new Response(JSON.stringify({ enabled: 'yes', flagKey: body.flagKey }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    const enabled =
      body.flagKey === BAYN_XENON_TRIPLE_RISK_FLAG_KEY
        ? tripleRisk
        : body.flagKey === BAYN_XENON_OBSERVED_RANKING_FLAG_KEY
          ? observedRanking
          : false
    return new Response(
      JSON.stringify({
        enabled,
        flagKey: body.flagKey,
        reason: 'DEFAULT_EVALUATION_REASON',
        requestId: `req-${calls.length}`,
        timestamp: '2026-12-29T14:32:01.000Z',
        segmentKeys: [],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }
  return {
    transport,
    calls,
    setTripleRisk: (enabled) => {
      tripleRisk = enabled
    },
    setObservedRanking: (enabled) => {
      observedRanking = enabled
    },
    setHttpStatus: (status, flagKey) => {
      forcedStatus = status
      forcedStatusFlag = flagKey
    },
    setMalformedFlag: (flagKey) => {
      malformedFlag = flagKey
    },
    setNetworkErrorFlag: (flagKey) => {
      networkErrorFlag = flagKey
    },
  }
}

const makeAdmissionFixture = (
  protocolDocument:
    | typeof candidateJevProtocolV59Document
    | typeof candidateJevProtocolV60Document
    | typeof candidateJevProtocolV60OrderFlowDocument
    | typeof candidateJevProtocolV61Document,
  options?: { readonly equityMicros?: string; readonly buyingPowerMicros?: string },
) => {
  const minute = 1
  const equityMicros = options?.equityMicros ?? PAPER_ACCOUNT_EQUITY_MICROS
  const buyingPowerMicros = options?.buyingPowerMicros ?? PAPER_ACCOUNT_BP_MICROS
  const { calendar, sessionDate } = streamingFixtureRequest()
  const open = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!.openAt
  const openMs = Date.parse(open)
  const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
  const observedAtMs = Date.parse(observedAt)
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = basePortfolio.brokerState.account.accountId
  const brokerStateBase = {
    ...basePortfolio.brokerState,
    account: {
      ...basePortfolio.brokerState.account,
      equityMicros,
      cashMicros: equityMicros,
      buyingPowerMicros,
      observedAt,
    },
    positions: [],
    positionsObservedAt: observedAt,
    orders: [],
    ordersObservedAt: observedAt,
    unknownOrderCount: 0,
  }
  const stateHash = Result.getOrThrow(reconciledStateHash(brokerStateBase))
  const brokerState = {
    ...brokerStateBase,
    reconciliation: {
      ...brokerStateBase.reconciliation,
      expectedHash: stateHash,
      observedHash: stateHash,
      reconciledAt: observedAt,
    },
  }
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, protocolDocument)
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    query,
    perSymbol(() => 0.002),
    100,
    perSymbol(() => 10_000),
  )
  const rawBars = raw.bars.map((bar) => ({
    ...bar,
    close: Date.parse(bar.eventAt) === openMs + (minute - 30) * 60_000 ? 100 : 100.2,
    volume: 50_000,
  }))
  const { snapshot } = streamingFixtureFromRaw({ ...raw, bars: rawBars }, query)
  const { xenonHistory, equityShortEligibility } = v59SessionFixture(
    query.candidateSymbols,
    accountId,
    observedAt,
    openMs,
    true,
    true,
  )
  const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'b'.repeat(64))
  const cycle = { ...makeInitialCycle(draft, observedAt), state: CycleState.Active }
  const strategy = makeJevStrategyRuntime(protocol, provenance)
  const makePricingSnapshot = (symbols: readonly string[], pricingAt: string) => {
    const pricingQuery = Result.getOrThrow(
      jevPricingQuery(draft, protocol, calendar, pricingAt, symbols, IntradaySnapshotPurpose.EntryPricing),
    )
    const endMs = Date.parse(pricingQuery.rangeEndAt)
    const quotes = symbols.map((symbol) => {
      const quote = snapshot.latestQuotes[symbol]!
      const eventAt = new Date(endMs).toISOString()
      return {
        ...quote,
        eventAt,
        ingestedAt: eventAt,
        bidPrice: 100.18,
        askPrice: 100.22,
        bidSize: 5_000,
        askSize: 5_000,
      }
    })
    const trades = symbols.flatMap((symbol) => {
      const trade = snapshot.trades.find((entry) => entry.symbol === symbol)!
      const print = (offset: number, relativeMs: number, price: number) => {
        const eventAt = new Date(endMs + relativeMs).toISOString()
        return { ...trade, sourceOffset: String(offset), eventAt, ingestedAt: eventAt, price }
      }
      return [print(1, -2_000, 100.2), print(2, 100, 100.2)]
    })
    return streamingFixtureFromRaw({ bars: [], quotes, trades }, pricingQuery).snapshot
  }
  const makeReconciliation = (at: string): ReconciliationPassResult => {
    const updatedBrokerStateBase = {
      ...brokerState,
      account: { ...brokerState.account, observedAt: at },
      positionsObservedAt: at,
      ordersObservedAt: at,
    }
    const updatedHash = Result.getOrThrow(reconciledStateHash(updatedBrokerStateBase))
    const updatedBrokerState = {
      ...updatedBrokerStateBase,
      reconciliation: {
        ...updatedBrokerStateBase.reconciliation,
        expectedHash: updatedHash,
        observedHash: updatedHash,
        reconciledAt: at,
      },
    }
    return {
      brokerState: updatedBrokerState,
      report: {
        reconciliation: updatedBrokerState.reconciliation,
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
        authority: {
          schemaVersion: legacyAuthorityStateSchemaVersion,
          generationHash: 'b'.repeat(64),
          maximum: Authority.Execution,
          effective: Authority.Execution,
          kill: KillState.Clear,
          version: 1,
          updatedAt: at,
        },
        authorityObservedAt: at,
        unknownMutationCount: 0,
        dailyTradedNotionalMicros: '0',
        dayStartEquityMicros: equityMicros,
        peakEquityMicros: equityMicros,
        sessionDrawdown: {
          highWaterEquityMicros: equityMicros,
          maxDrawdownBpsFloor: 0,
          priorDenial: false,
        },
      },
    }
  }
  return {
    calendar: Schema.decodeUnknownSync(MarketCalendarObservationSchema)(calendar),
    sessionDate,
    observedAt,
    observedAtMs,
    accountId,
    protocol,
    query,
    snapshot,
    xenonHistory,
    equityShortEligibility,
    draft,
    cycle,
    strategy,
    makePricingSnapshot,
    makeReconciliation,
  }
}

interface PipelineRunOptions {
  readonly fixture: ReturnType<typeof makeAdmissionFixture>
  readonly policy: Policy
  readonly featureFlagsLayer: Layer.Layer<BaynFeatureFlagsService>
  readonly startAtMs?: number
  readonly vetoSymbols?: ReadonlySet<string>
  readonly onJevRequest?: (symbol: string) => void
  readonly onPricingSnapshot?: () => void
  readonly onReconcileForPricing?: () => void
  readonly resumeBatch?: {
    readonly batchStore: JevBatchStore['Service']
    readonly workStore: JevInferenceWorkStore['Service']
  }
}

const runAdmissionPipeline = async (options: PipelineRunOptions) => {
  const { fixture, policy, featureFlagsLayer, vetoSymbols = new Set() } = options
  const storedBatches = new Map<string, JevBatchEvidence>()
  const activeVetoSymbols = vetoSymbols
  const baseBrokerReads = shortEntryBrokerReads(
    fixture.makeReconciliation(fixture.observedAt).brokerState.account,
    fixture.observedAt,
  )
  const brokerReadService = {
    ...baseBrokerReads,
    marketCalendar: (query: Parameters<BrokerRead['Service']['marketCalendar']>[0]) =>
      Effect.succeed({
        value: fixture.calendar,
        evidence: {
          requestId: 'cal-fixture',
          status: 200,
          contentHash: 'f'.repeat(64),
          observedAt: fixture.observedAt,
          query,
        },
      }),
  } as unknown as BrokerRead['Service']

  const jevHttpClient = HttpClient.make((request) =>
    Effect.gen(function* () {
      if (request.body._tag !== 'Uint8Array') {
        throw new Error('Expected Uint8Array body')
      }
      const raw =
        request.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(request.body.body) : request.body.body
      const parsed = JSON.parse(Buffer.from(raw).toString('utf8')) as V59XenonJevRequest
      const symbol = parsed.state.symbol
      options.onJevRequest?.(symbol)
      yield* TestClock.adjust('10 millis')
      const response = makeV59Response(parsed, activeVetoSymbols.has(symbol) ? { brokenTape: 0.95 } : undefined)
      return HttpClientResponse.fromWeb(request, new Response(JSON.stringify(response), { status: 200 }))
    }),
  )

  const defaultBatchStore: JevBatchStore['Service'] = {
    read: (batchId) => Effect.succeed(storedBatches.get(batchId) ?? null),
    pending: () => Effect.succeed([]),
    begin: (batch) =>
      Effect.gen(function* () {
        const claimedAt = new Date(yield* Clock.currentTimeMillis).toISOString()
        const dispatches = batch.plan.candidates
          .filter((candidate) => candidate.status === 'REQUESTED')
          .map((candidate) => Result.getOrThrow(makeJevDispatch({ request: candidate.request, claimedAt })))
        const evidence = retainJevBatchPreparation({ plan: batch.plan, result: null }, batch)
        storedBatches.set(batch.plan.batchId, evidence)
        return { ...evidence, dispatches, admissionKind: 'ClaimedForLocalEvaluation' as const }
      }),
    finish: () => Effect.die('unexpected finish'),
    complete: (plan, _obs, result) =>
      Effect.sync(() => {
        const started = storedBatches.get(plan.batchId)
        const prepared = started && retainedJevBatchPreparation(started)
        if (!prepared) throw new Error('Expected the admitted batch')
        const evidence = retainJevBatchPreparation({ plan, result }, prepared)
        storedBatches.set(plan.batchId, evidence)
        return evidence
      }),
  }

  const defaultWorkStore: JevInferenceWorkStore['Service'] = {
    pending: () => Effect.succeed([]),
    settleExpired: () => Effect.succeed({ sealed: 0, failed: 0, remaining: false }),
    read: () => Effect.succeed(null),
    claim: () => Effect.die('unexpected claim'),
    resume: () => Effect.succeed(null),
  }

  const startMs = options.startAtMs ?? fixture.observedAtMs
  const startAt = new Date(startMs).toISOString()
  const input = {
    authorityGenerationHash: 'b'.repeat(64),
    cycle: fixture.cycle,
    executionModel: fixture.protocol.executionModel,
    policy,
    strategy: fixture.strategy,
    reconcile: Effect.succeed(fixture.makeReconciliation(startAt)),
    reconcileForPricing: () =>
      Effect.gen(function* () {
        options.onReconcileForPricing?.()
        yield* TestClock.adjust('10 millis')
        const nowMs = yield* Clock.currentTimeMillis
        const at = new Date(nowMs).toISOString()
        return {
          reconciliation: fixture.makeReconciliation(at),
          freshUntil: nowMs + 30_000,
        }
      }),
    intradayMarketData: {
      check: Effect.void,
      loadSnapshot: (query: IntradaySnapshotQuery) =>
        Clock.currentTimeMillis.pipe(
          Effect.map((nowMs) => {
            if (query.purpose === IntradaySnapshotPurpose.EntryPricing) {
              options.onPricingSnapshot?.()
              return fixture.makePricingSnapshot(query.symbols ?? query.universe, new Date(nowMs).toISOString())
            }
            return fixture.snapshot
          }),
        ),
      verifyReference: () => Effect.die('unused'),
    },
  }

  const layers = Layer.mergeAll(
    Logger.layer([]),
    entryInferenceFixtureLayer,
    featureFlagsLayer,
    Layer.succeed(BrokerRead, brokerReadService),
    Layer.succeed(XenonHistorySource, { load: () => Effect.succeed(fixture.xenonHistory) }),
    Layer.succeed(CandidateObservationStore, {
      record: () => Effect.void,
      latestJevWindowEnd: () => Effect.succeed(Option.none()),
    }),
    Layer.succeed(JevEvaluationStore, {
      read: () => Effect.succeed(null),
      abandon: () => Effect.die('unused'),
      recordAll: () => Effect.succeed(new Map()),
    }),
    Layer.succeed(JevBatchStore, options.resumeBatch?.batchStore ?? defaultBatchStore),
    Layer.succeed(JevInferenceWorkStore, options.resumeBatch?.workStore ?? defaultWorkStore),
    JevClientLive(Redacted.make('test-key-never-logged'), 10_000).pipe(
      Layer.provide(Layer.succeed(HttpClient.HttpClient, jevHttpClient)),
    ),
    Layer.succeed(DecisionConstruction, {
      observe: constructObserveShadowDecision,
      execution: constructExecutionDecision,
    }),
  )

  return Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs)
      const prep = yield* Effect.fromResult(prepareObserveDecisionReads(input))
      const read = yield* readObserveDecisionFacts(input, prep, Authority.Execution)
      const sessionBinding = yield* Effect.fromResult(prepareExecutionSessionBinding(input, read.facts))
      const { compiled, facts } = yield* compileObserveStrategyDecision(
        input,
        read.facts,
        sessionBinding,
        Authority.Execution,
        read.portfolio,
        observeNativeEntry,
      )
      const rawDocument = yield* buildCompiledCycleDecision(
        input,
        { authorityRequirement: Authority.Execution, documentMode: Authority.Execution },
        compiled,
        facts,
      )
      if (rawDocument.schemaVersion !== 'bayn.paper-cycle-decision.v2') {
        throw new Error(`Expected execution decision document, got ${rawDocument.schemaVersion}`)
      }
      return { compiled, facts, document: rawDocument, storedBatches }
    }).pipe(Effect.result, Effect.provide(layers), Effect.provide(TestClock.layer())),
  )
}

const verifyColdReplay = (document: ExecutionDecisionDocument, protocol: JevProtocol) => {
  const wire = JSON.parse(JSON.stringify(document)) as unknown
  const registered = decodeRegisteredJevExecutionDecisionDocument(wire, protocol)
  expect(Result.isSuccess(registered)).toBe(true)
  const decoded = decodeExecutionDecisionDocument(wire)
  expect(Result.isSuccess(decoded)).toBe(true)
  return wire
}

const plannedShares = (document: ExecutionDecisionDocument): bigint => {
  expect(document.targetPlan.intentTargets.length).toBeGreaterThan(0)
  return BigInt(document.targetPlan.intentTargets[0]!.quantityAtoms) / quantityScale
}

describe('V60 3x Flipt runtime admission through observe-composition', () => {
  test('v59 with Flipt xenonTripleRisk=true stays at 1x and passes cold replay', async () => {
    const fixture = makeAdmissionFixture(candidateJevProtocolV59Document)
    const policy = Result.getOrThrow(
      strategyExecutionRiskPolicy(fixture.accountId, fixture.strategy, BrokerEnvironment.Sandbox),
    )
    expect(policy.schemaVersion).toBe('bayn.execution-risk-policy.v7')
    const flipt = makeControlledFliptTransport(true)

    const result = await runAdmissionPipeline({
      fixture,
      policy,
      featureFlagsLayer: BaynFeatureFlagsLive(fliptConfig, flipt.transport),
    })
    expect(Result.isSuccess(result)).toBe(true)
    const { compiled, document } = Result.getOrThrow(result)

    expect(flipt.calls).toHaveLength(BAYN_FEATURE_FLAG_CATALOG.length)
    expect(compiled.featureFlags?.xenonTripleRisk).toBe(false)
    expect(document.strategyDecision?.schemaVersion).toBe('bayn.jev-entry-target.v7')
    if (document.strategyDecision?.schemaVersion === 'bayn.jev-entry-target.v7') {
      expect(document.strategyDecision.featureFlags).toBeUndefined()
    }
    expect(document.dispatchable).toBe(true)
    expect(document.deltaRisk.length).toBeGreaterThan(0)
    expect(document.deltaRisk.every((entry) => entry.evaluation.decision.outcome === RiskOutcome.Approved)).toBe(true)
    expect(plannedShares(document)).toBeGreaterThan(0n)
    verifyColdReplay(document, fixture.protocol)
  })

  test('v60 + V8 always admits normal 210bp sizing regardless of Flipt state while v60 + V7 stays 1x', async () => {
    const v59Fixture = makeAdmissionFixture(candidateJevProtocolV59Document)
    const v59Policy = Result.getOrThrow(
      strategyExecutionRiskPolicy(v59Fixture.accountId, v59Fixture.strategy, BrokerEnvironment.Sandbox),
    )
    const v59Run = Result.getOrThrow(
      await runAdmissionPipeline({
        fixture: v59Fixture,
        policy: v59Policy,
        featureFlagsLayer: BaynFeatureFlagsLive(fliptConfig, makeControlledFliptTransport(false).transport),
      }),
    )
    const baselineShares = plannedShares(v59Run.document)
    const baselineSymbol = v59Run.document.targetPlan.intentTargets[0]!.symbol

    const v60Fixture = makeAdmissionFixture(candidateJevProtocolV60Document)
    const v60Policy = Result.getOrThrow(
      strategyExecutionRiskPolicy(v60Fixture.accountId, v60Fixture.strategy, BrokerEnvironment.Sandbox),
    )
    expect(v60Policy.schemaVersion).toBe('bayn.execution-risk-policy.v8')

    // Retired Flipt triple-risk key is never queried; entitled V60 + V8 gets normal 210bp sizing
    const fliptOff = makeControlledFliptTransport(false)
    const offRun = Result.getOrThrow(
      await runAdmissionPipeline({
        fixture: v60Fixture,
        policy: v60Policy,
        featureFlagsLayer: BaynFeatureFlagsLive(fliptConfig, fliptOff.transport),
      }),
    )
    expect(fliptOff.calls).toEqual([BAYN_XENON_OBSERVED_RANKING_FLAG_KEY])
    expect(offRun.compiled.featureFlags?.xenonTripleRisk).toBe(true)
    expect(offRun.compiled.featureFlags?.xenonObservedRanking).toBe(false)
    if (offRun.document.strategyDecision?.schemaVersion === 'bayn.jev-entry-target.v7') {
      expect(offRun.document.strategyDecision.featureFlags).toEqual({
        schemaVersion: entryFeatureFlagsVersion,
        xenonTripleRisk: true,
        xenonObservedRanking: false,
      })
    }
    expect(offRun.document.dispatchable).toBe(true)
    expect(offRun.document.deltaRisk.every((entry) => entry.evaluation.decision.outcome === RiskOutcome.Approved)).toBe(
      true,
    )
    expect(offRun.document.targetPlan.intentTargets[0]!.symbol).toBe(baselineSymbol)
    expect(plannedShares(offRun.document)).toBeGreaterThan(baselineShares)
    verifyColdReplay(offRun.document, v60Fixture.protocol)

    // Transport HTTP 500 -> normal 210bp preserved, observed ranking fails closed to false
    const fliptError = makeControlledFliptTransport(false, true)
    fliptError.setHttpStatus(500)
    const errRun = Result.getOrThrow(
      await runAdmissionPipeline({
        fixture: v60Fixture,
        policy: v60Policy,
        featureFlagsLayer: BaynFeatureFlagsLive(fliptConfig, fliptError.transport),
      }),
    )
    expect(fliptError.calls).toEqual([BAYN_XENON_OBSERVED_RANKING_FLAG_KEY])
    expect(errRun.compiled.featureFlags).toEqual({ xenonTripleRisk: true, xenonObservedRanking: false })
    expect(errRun.document.dispatchable).toBe(true)
    expect(plannedShares(errRun.document)).toBe(plannedShares(offRun.document))
    verifyColdReplay(errRun.document, v60Fixture.protocol)

    // V60 paired with V7 policy -> not entitled, stays 1x
    const v7Policy = Result.getOrThrow(
      makeV7PaperExecutionRiskPolicy(v60Fixture.accountId, v60Fixture.protocol.candidateSymbols),
    )
    expect(v7Policy.schemaVersion).toBe('bayn.execution-risk-policy.v7')
    const fliptOn = makeControlledFliptTransport(true)
    const mismatchRun = Result.getOrThrow(
      await runAdmissionPipeline({
        fixture: v60Fixture,
        policy: v7Policy,
        featureFlagsLayer: BaynFeatureFlagsLive(fliptConfig, fliptOn.transport),
      }),
    )
    expect(mismatchRun.compiled.featureFlags?.xenonTripleRisk).toBe(false)
    expect(mismatchRun.document.dispatchable).toBe(true)
    expect(plannedShares(mismatchRun.document)).toBe(baselineShares)
    verifyColdReplay(mismatchRun.document, v60Fixture.protocol)
  })

  test('v60 + V8 admits normal 210bp under V8 envelope and rejects tampered cold replay', async () => {
    const fixture = makeAdmissionFixture(candidateJevProtocolV60Document)
    const policy = Result.getOrThrow(
      strategyExecutionRiskPolicy(fixture.accountId, fixture.strategy, BrokerEnvironment.Sandbox),
    )
    expect(policy.schemaVersion).toBe('bayn.execution-risk-policy.v8')

    // Reference 1x under V7 policy
    const v7Policy = Result.getOrThrow(
      makeV7PaperExecutionRiskPolicy(fixture.accountId, fixture.protocol.candidateSymbols),
    )
    const offRun = Result.getOrThrow(
      await runAdmissionPipeline({
        fixture,
        policy: v7Policy,
        featureFlagsLayer: BaynFeatureFlagsLive(fliptConfig, makeControlledFliptTransport(false).transport),
      }),
    )
    const onFlipt = makeControlledFliptTransport(false)
    const onRun = Result.getOrThrow(
      await runAdmissionPipeline({
        fixture,
        policy,
        featureFlagsLayer: BaynFeatureFlagsLive(fliptConfig, onFlipt.transport),
      }),
    )
    expect(onFlipt.calls).toHaveLength(BAYN_FEATURE_FLAG_CATALOG.length)
    expect(onRun.compiled.featureFlags?.xenonTripleRisk).toBe(true)
    expect(onRun.document.strategyDecision?.schemaVersion).toBe('bayn.jev-entry-target.v7')
    if (onRun.document.strategyDecision?.schemaVersion === 'bayn.jev-entry-target.v7') {
      expect(onRun.document.strategyDecision.featureFlags?.xenonTripleRisk).toBe(true)
    }
    expect(onRun.document.dispatchable).toBe(true)
    expect(onRun.document.deltaRisk.length).toBeGreaterThan(0)
    expect(onRun.document.deltaRisk.every((entry) => entry.evaluation.decision.outcome === RiskOutcome.Approved)).toBe(
      true,
    )
    const shares1xFull = plannedShares(offRun.document)
    const shares3xFull = plannedShares(onRun.document)
    expect(shares3xFull).toBeGreaterThan(shares1xFull)

    const wire = verifyColdReplay(onRun.document, fixture.protocol) as {
      strategyDecision: { featureFlags: { xenonTripleRisk: boolean } }
    }
    // Tampering persisted feature flag fails cold replay verification
    const tampered = JSON.parse(JSON.stringify(wire)) as {
      strategyDecision: { featureFlags: { xenonTripleRisk: boolean } }
    }
    tampered.strategyDecision.featureFlags.xenonTripleRisk = false
    expect(Result.isFailure(decodeRegisteredJevExecutionDecisionDocument(tampered, fixture.protocol))).toBe(true)

    // Unclipped 3x: veto 2 directional legs so remaining hedge + 1 directional leg fit inside V8 $278,717 cap
    const portfolio =
      offRun.document.strategyDecision?.schemaVersion === 'bayn.jev-entry-target.v7'
        ? offRun.document.strategyDecision.evidence.observation.portfolio
        : undefined
    expect(portfolio).toBeDefined()
    const basePlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(
        {
          protocol: fixture.protocol,
          snapshot: fixture.snapshot,
          portfolio: portfolio!,
          xenonHistory: fixture.xenonHistory,
        },
        { graceMinutes: 2 },
      ),
    )
    const directionalSymbols = basePlan.fullOriginatingOrders
      .filter((o) => o.action === 'ENTER' && o.tag.startsWith('F1_') && o.tag !== 'F1_MEGA_HEDGE')
      .map((o) => o.symbol)
    expect(directionalSymbols.length).toBeGreaterThanOrEqual(2)
    const vetoTwo = new Set(directionalSymbols.slice(0, 2))

    const offVetoRun = Result.getOrThrow(
      await runAdmissionPipeline({
        fixture,
        policy: v7Policy,
        featureFlagsLayer: BaynFeatureFlagsLive(fliptConfig, makeControlledFliptTransport(false).transport),
        vetoSymbols: vetoTwo,
      }),
    )
    const onVetoRun = Result.getOrThrow(
      await runAdmissionPipeline({
        fixture,
        policy,
        featureFlagsLayer: BaynFeatureFlagsLive(fliptConfig, makeControlledFliptTransport(false).transport),
        vetoSymbols: vetoTwo,
      }),
    )
    const shares1xVeto = plannedShares(offVetoRun.document)
    const shares3xVeto = plannedShares(onVetoRun.document)
    expect(onVetoRun.document.dispatchable).toBe(true)
    expect(shares1xVeto).toBeGreaterThan(0n)
    expect(shares3xVeto).toBeGreaterThanOrEqual(shares1xVeto * 3n - 1n)
    expect(shares3xVeto).toBeLessThanOrEqual(shares1xVeto * 3n + 1n)
    verifyColdReplay(onVetoRun.document, fixture.protocol)
  })

  test('mid-evaluation remote Flipt flip keeps normalized 210bp sizing and one observed-ranking snapshot', async () => {
    const fixture = makeAdmissionFixture(candidateJevProtocolV60Document)
    const policy = Result.getOrThrow(
      strategyExecutionRiskPolicy(fixture.accountId, fixture.strategy, BrokerEnvironment.Sandbox),
    )
    const baseline3x = plannedShares(
      Result.getOrThrow(
        await runAdmissionPipeline({
          fixture,
          policy,
          featureFlagsLayer: BaynFeatureFlagsLive(fliptConfig, makeControlledFliptTransport(false).transport),
        }),
      ).document,
    )

    // Flipping retired triple-risk flag mid-evaluation never alters normalized 210bp sizing
    const flipOff = makeControlledFliptTransport(true)
    const trueToFalse = Result.getOrThrow(
      await runAdmissionPipeline({
        fixture,
        policy,
        featureFlagsLayer: BaynFeatureFlagsLive(fliptConfig, flipOff.transport),
        onJevRequest: () => flipOff.setTripleRisk(false),
        onReconcileForPricing: () => flipOff.setTripleRisk(false),
        onPricingSnapshot: () => flipOff.setTripleRisk(false),
      }),
    )
    expect(flipOff.calls).toHaveLength(BAYN_FEATURE_FLAG_CATALOG.length)
    expect(trueToFalse.compiled.featureFlags?.xenonTripleRisk).toBe(true)
    expect(plannedShares(trueToFalse.document)).toBe(baseline3x)
    expect(trueToFalse.document.dispatchable).toBe(true)
    verifyColdReplay(trueToFalse.document, fixture.protocol)

    const flipOn = makeControlledFliptTransport(false)
    const falseToTrue = Result.getOrThrow(
      await runAdmissionPipeline({
        fixture,
        policy,
        featureFlagsLayer: BaynFeatureFlagsLive(fliptConfig, flipOn.transport),
        onJevRequest: () => flipOn.setTripleRisk(true),
        onReconcileForPricing: () => flipOn.setTripleRisk(true),
        onPricingSnapshot: () => flipOn.setTripleRisk(true),
      }),
    )
    expect(flipOn.calls).toHaveLength(BAYN_FEATURE_FLAG_CATALOG.length)
    expect(falseToTrue.compiled.featureFlags?.xenonTripleRisk).toBe(true)
    expect(plannedShares(falseToTrue.document)).toBe(baseline3x)
    expect(falseToTrue.document.dispatchable).toBe(true)
    verifyColdReplay(falseToTrue.document, fixture.protocol)
  })

  test('broken BaynFeatureFlagsService.snapshot defect fails observed ranking closed while keeping normal 210bp', async () => {
    const fixture = makeAdmissionFixture(candidateJevProtocolV60Document)
    const policy = Result.getOrThrow(
      strategyExecutionRiskPolicy(fixture.accountId, fixture.strategy, BrokerEnvironment.Sandbox),
    )
    const baseline3x = plannedShares(
      Result.getOrThrow(
        await runAdmissionPipeline({
          fixture,
          policy,
          featureFlagsLayer: BaynFeatureFlagsLive(fliptConfig, makeControlledFliptTransport(false).transport),
        }),
      ).document,
    )
    const brokenLayer = Layer.succeed(BaynFeatureFlagsService, {
      evaluateBoolean: () => Effect.die(new Error('flipt exploded')),
      snapshot: Effect.die(new Error('flipt exploded')),
    })
    const result = await runAdmissionPipeline({
      fixture,
      policy,
      featureFlagsLayer: brokenLayer,
    })
    expect(Result.isSuccess(result)).toBe(true)
    const run = Result.getOrThrow(result)
    expect(run.compiled.featureFlags).toEqual({
      xenonTripleRisk: true,
      xenonObservedRanking: false,
    })
    expect(run.document.dispatchable).toBe(true)
    expect(plannedShares(run.document)).toBe(baseline3x)
    verifyColdReplay(run.document, fixture.protocol)
  })

  test('retained and restored batches preserve normalized 210bp sizing and reject a different signal plan before pricing', async () => {
    const fixture = makeAdmissionFixture(candidateJevProtocolV60Document)
    const policy = Result.getOrThrow(
      strategyExecutionRiskPolicy(fixture.accountId, fixture.strategy, BrokerEnvironment.Sandbox),
    )
    const pass1 = Result.getOrThrow(
      await runAdmissionPipeline({
        fixture,
        policy,
        featureFlagsLayer: BaynFeatureFlagsLive(fliptConfig, makeControlledFliptTransport(false).transport),
      }),
    )
    const baseline3x = plannedShares(pass1.document)
    expect(pass1.compiled.featureFlags?.xenonTripleRisk).toBe(true)
    expect(pass1.storedBatches.size).toBe(1)
    const [savedBatchId, retained] = [...pass1.storedBatches.entries()][0]!
    expect(retained.result).not.toBeNull()
    expect(retainedJevBatchPreparation(retained)).toBeDefined()
    const targetObs =
      pass1.document.strategyDecision?.schemaVersion === 'bayn.jev-entry-target.v7'
        ? pass1.document.strategyDecision.evidence.observation
        : undefined
    expect(targetObs).toBeDefined()
    const restored = Result.getOrThrow(restoreJevObservation(JSON.parse(JSON.stringify(targetObs))))

    const resumeAtMs = Date.parse(retained.result!.completedAt) + 1
    let pricingReads = 0
    const resume = (savedEvidence: JevBatchEvidence, observedRanking: boolean) =>
      runAdmissionPipeline({
        fixture,
        policy,
        startAtMs: resumeAtMs,
        featureFlagsLayer: BaynFeatureFlagsLive(
          fliptConfig,
          makeControlledFliptTransport(false, observedRanking).transport,
        ),
        onJevRequest: () => {
          throw new Error('Resume must not request another answer')
        },
        onPricingSnapshot: () => {
          pricingReads++
        },
        resumeBatch: {
          batchStore: {
            read: (batchId) => Effect.succeed(batchId === savedBatchId ? savedEvidence : null),
            pending: () => Effect.succeed([]),
            begin: () => Effect.die('Resume must not admit another batch'),
            finish: () => Effect.die('Resume must not seal another batch'),
            complete: () => Effect.die('Resume must not rewrite completed evidence'),
          },
          workStore: {
            pending: () => Effect.succeed([]),
            settleExpired: () => Effect.succeed({ sealed: 0, failed: 0, remaining: false }),
            read: () => Effect.succeed(null),
            claim: () => Effect.die('unexpected claim'),
            resume: (cycleId, generation) => {
              expect(cycleId).toBe(savedEvidence.plan.cycleId)
              expect(generation).toBe(savedEvidence.plan.authorityGenerationHash)
              return Effect.succeed({ batchId: savedBatchId, loadSource: Effect.succeed(restored) })
            },
          },
        },
      })
    for (const saved of [structuredClone(retained), retained]) {
      const resumed = Result.getOrThrow(await resume(saved, false))
      expect(resumed.compiled.featureFlags?.xenonTripleRisk).toBe(true)
      if (resumed.document.strategyDecision?.schemaVersion === 'bayn.jev-entry-target.v7') {
        expect(resumed.document.strategyDecision.featureFlags).toEqual({
          schemaVersion: entryFeatureFlagsVersion,
          xenonTripleRisk: true,
          xenonObservedRanking: false,
        })
      }
      expect(resumed.document.dispatchable).toBe(true)
      expect(plannedShares(resumed.document)).toBe(baseline3x)
      verifyColdReplay(resumed.document, fixture.protocol)

      const priorReads = pricingReads
      const changedPlan = await resume(saved, true)
      expect(Result.isFailure(changedPlan)).toBe(true)
      expect(pricingReads).toBe(priorReads)
    }
  })

  test('xenonObservedRanking is clamped on v59/V7, bound as minimal 2-field v3 on v60/V8, and fails closed on Flipt faults', async () => {
    const v59Fixture = makeAdmissionFixture(candidateJevProtocolV59Document)
    const v59Policy = Result.getOrThrow(
      strategyExecutionRiskPolicy(v59Fixture.accountId, v59Fixture.strategy, BrokerEnvironment.Sandbox),
    )
    const v59Flipt = makeControlledFliptTransport(false, true)
    const v59Run = Result.getOrThrow(
      await runAdmissionPipeline({
        fixture: v59Fixture,
        policy: v59Policy,
        featureFlagsLayer: BaynFeatureFlagsLive(fliptConfig, v59Flipt.transport),
      }),
    )
    expect(v59Flipt.calls).toHaveLength(1)
    expect(v59Run.compiled.featureFlags?.xenonObservedRanking).toBe(false)
    if (v59Run.document.strategyDecision?.schemaVersion === 'bayn.jev-entry-target.v7') {
      expect(v59Run.document.strategyDecision.featureFlags).toBeUndefined()
    }
    verifyColdReplay(v59Run.document, v59Fixture.protocol)

    const v60Fixture = makeAdmissionFixture(candidateJevProtocolV60Document)
    const v60Policy = Result.getOrThrow(
      strategyExecutionRiskPolicy(v60Fixture.accountId, v60Fixture.strategy, BrokerEnvironment.Sandbox),
    )
    const v60OnFlipt = makeControlledFliptTransport(false, true)
    const v60OnRun = Result.getOrThrow(
      await runAdmissionPipeline({
        fixture: v60Fixture,
        policy: v60Policy,
        featureFlagsLayer: BaynFeatureFlagsLive(fliptConfig, v60OnFlipt.transport),
      }),
    )
    expect(v60OnFlipt.calls).toHaveLength(1)
    expect(v60OnRun.compiled.featureFlags?.xenonObservedRanking).toBe(true)
    if (v60OnRun.document.strategyDecision?.schemaVersion === 'bayn.jev-entry-target.v7') {
      expect(v60OnRun.document.strategyDecision.featureFlags).toEqual({
        schemaVersion: entryFeatureFlagsVersion,
        xenonTripleRisk: true,
        xenonObservedRanking: true,
      })
    }
    const wire = verifyColdReplay(v60OnRun.document, v60Fixture.protocol)
    const tampered = JSON.parse(JSON.stringify(wire)) as {
      strategyDecision: { featureFlags: { xenonObservedRanking: boolean } }
    }
    tampered.strategyDecision.featureFlags.xenonObservedRanking = false
    expect(Result.isFailure(decodeRegisteredJevExecutionDecisionDocument(tampered, v60Fixture.protocol))).toBe(true)

    const errFlipt = makeControlledFliptTransport(false, true)
    errFlipt.setHttpStatus(500)
    const errRun = Result.getOrThrow(
      await runAdmissionPipeline({
        fixture: v60Fixture,
        policy: v60Policy,
        featureFlagsLayer: BaynFeatureFlagsLive(fliptConfig, errFlipt.transport),
      }),
    )
    expect(errRun.compiled.featureFlags?.xenonObservedRanking).toBe(false)
    if (errRun.document.strategyDecision?.schemaVersion === 'bayn.jev-entry-target.v7') {
      expect(errRun.document.strategyDecision.featureFlags).toEqual({
        schemaVersion: entryFeatureFlagsVersion,
        xenonTripleRisk: true,
        xenonObservedRanking: false,
      })
    }
    verifyColdReplay(errRun.document, v60Fixture.protocol)

    const malformedFlipt = makeControlledFliptTransport(false, true)
    malformedFlipt.setMalformedFlag(BAYN_XENON_OBSERVED_RANKING_FLAG_KEY)
    const malformedRun = Result.getOrThrow(
      await runAdmissionPipeline({
        fixture: v60Fixture,
        policy: v60Policy,
        featureFlagsLayer: BaynFeatureFlagsLive(fliptConfig, malformedFlipt.transport),
      }),
    )
    expect(malformedRun.compiled.featureFlags?.xenonObservedRanking).toBe(false)
    if (malformedRun.document.strategyDecision?.schemaVersion === 'bayn.jev-entry-target.v7') {
      expect(malformedRun.document.strategyDecision.featureFlags).toEqual({
        schemaVersion: entryFeatureFlagsVersion,
        xenonTripleRisk: true,
        xenonObservedRanking: false,
      })
    }
    verifyColdReplay(malformedRun.document, v60Fixture.protocol)

    const missingRun = Result.getOrThrow(
      await runAdmissionPipeline({
        fixture: v60Fixture,
        policy: v60Policy,
        featureFlagsLayer: Layer.empty as unknown as Layer.Layer<BaynFeatureFlagsService>,
      }),
    )
    expect(missingRun.compiled.featureFlags?.xenonObservedRanking).toBe(false)
    if (missingRun.document.strategyDecision?.schemaVersion === 'bayn.jev-entry-target.v7') {
      expect(missingRun.document.strategyDecision.featureFlags).toEqual({
        schemaVersion: entryFeatureFlagsVersion,
        xenonTripleRisk: true,
        xenonObservedRanking: false,
      })
    }
    verifyColdReplay(missingRun.document, v60Fixture.protocol)
  })

  test('failure fetching xenonObservedRanking fails ranking closed while preserving normal 210bp on V60/V8', async () => {
    const fixture = makeAdmissionFixture(candidateJevProtocolV60Document)
    const policy = Result.getOrThrow(
      strategyExecutionRiskPolicy(fixture.accountId, fixture.strategy, BrokerEnvironment.Sandbox),
    )
    const baseline3x = plannedShares(
      Result.getOrThrow(
        await runAdmissionPipeline({
          fixture,
          policy,
          featureFlagsLayer: BaynFeatureFlagsLive(fliptConfig, makeControlledFliptTransport(false, false).transport),
        }),
      ).document,
    )

    const partialFaults: ReadonlyArray<{
      readonly label: string
      readonly configure: (flipt: ControlledFliptTransport) => void
    }> = [
      {
        label: 'http-500-on-observed-ranking',
        configure: (flipt) => flipt.setHttpStatus(500, BAYN_XENON_OBSERVED_RANKING_FLAG_KEY),
      },
      {
        label: 'malformed-observed-ranking',
        configure: (flipt) => flipt.setMalformedFlag(BAYN_XENON_OBSERVED_RANKING_FLAG_KEY),
      },
      {
        label: 'network-error-on-observed-ranking',
        configure: (flipt) => flipt.setNetworkErrorFlag(BAYN_XENON_OBSERVED_RANKING_FLAG_KEY),
      },
    ]

    for (const fault of partialFaults) {
      const flipt = makeControlledFliptTransport(false, true)
      fault.configure(flipt)
      const run = Result.getOrThrow(
        await runAdmissionPipeline({
          fixture,
          policy,
          featureFlagsLayer: BaynFeatureFlagsLive(fliptConfig, flipt.transport),
        }),
      )
      expect(run.compiled.featureFlags, fault.label).toEqual({
        xenonTripleRisk: true,
        xenonObservedRanking: false,
      })
      expect(plannedShares(run.document), fault.label).toBe(baseline3x)
      if (run.document.strategyDecision?.schemaVersion === 'bayn.jev-entry-target.v7') {
        expect(run.document.strategyDecision.featureFlags, fault.label).toEqual({
          schemaVersion: entryFeatureFlagsVersion,
          xenonTripleRisk: true,
          xenonObservedRanking: false,
        })
      }
      verifyColdReplay(run.document, fixture.protocol)
    }
  })

  test('v60 order-flow runs normal 210bp + observed ranking under V8 while v59 stays read-only on V7', async () => {
    const flowFixture = makeAdmissionFixture(candidateJevProtocolV60OrderFlowDocument)
    const flowPolicy = Result.getOrThrow(
      strategyExecutionRiskPolicy(flowFixture.accountId, flowFixture.strategy, BrokerEnvironment.Sandbox),
    )
    expect(flowPolicy.schemaVersion).toBe('bayn.execution-risk-policy.v8')
    const v7Policy = Result.getOrThrow(
      makeV7PaperExecutionRiskPolicy(flowFixture.accountId, flowFixture.protocol.candidateSymbols),
    )
    const v7Hash = Result.getOrThrow(canonicalHashV1Result(v7Policy))
    expect(
      Result.isFailure(
        strategyExecutionRiskPolicy(flowFixture.accountId, flowFixture.strategy, BrokerEnvironment.Sandbox, v7Hash),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        strategyExecutionRiskPolicy(flowFixture.accountId, flowFixture.strategy, BrokerEnvironment.Live),
      ),
    ).toBe(true)

    const offRun = Result.getOrThrow(
      await runAdmissionPipeline({
        fixture: flowFixture,
        policy: v7Policy,
        featureFlagsLayer: BaynFeatureFlagsLive(fliptConfig, makeControlledFliptTransport(false, false).transport),
      }),
    )
    const baselineShares = plannedShares(offRun.document)
    const onFlipt = makeControlledFliptTransport(false, true)
    const onRun = Result.getOrThrow(
      await runAdmissionPipeline({
        fixture: flowFixture,
        policy: flowPolicy,
        featureFlagsLayer: BaynFeatureFlagsLive(fliptConfig, onFlipt.transport),
      }),
    )
    expect(onFlipt.calls).toHaveLength(1)
    expect(onRun.compiled.featureFlags).toEqual({
      xenonTripleRisk: true,
      xenonObservedRanking: true,
    })
    expect(plannedShares(onRun.document)).toBeGreaterThan(baselineShares)
    expect(onRun.document.riskPolicy?.schemaVersion).toBe('bayn.execution-risk-policy.v8')
    if (onRun.document.strategyDecision?.schemaVersion === 'bayn.jev-entry-target.v7') {
      expect(onRun.document.strategyDecision.featureFlags).toEqual({
        schemaVersion: entryFeatureFlagsVersion,
        xenonTripleRisk: true,
        xenonObservedRanking: true,
      })
      const obsProtocol = onRun.document.strategyDecision.evidence.observation.protocol
      expect(obsProtocol.schemaVersion).toBe('bayn.jev.protocol.v60')
      expect('equityPolicyHash' in obsProtocol ? obsProtocol.equityPolicyHash : undefined).toBe(
        v60OrderFlowEquityPolicyHash,
      )
    } else {
      throw new Error('expected bayn.jev-entry-target.v7 decision')
    }
    verifyColdReplay(onRun.document, flowFixture.protocol)

    const v59Fixture = makeAdmissionFixture(candidateJevProtocolV59Document)
    const v59Policy = Result.getOrThrow(
      strategyExecutionRiskPolicy(v59Fixture.accountId, v59Fixture.strategy, BrokerEnvironment.Sandbox),
    )
    expect(v59Policy.schemaVersion).toBe('bayn.execution-risk-policy.v7')
    const v59BothOn = makeControlledFliptTransport(true, true)
    const v59Run = Result.getOrThrow(
      await runAdmissionPipeline({
        fixture: v59Fixture,
        policy: v59Policy,
        featureFlagsLayer: BaynFeatureFlagsLive(fliptConfig, v59BothOn.transport),
      }),
    )
    expect(v59BothOn.calls).toHaveLength(1)
    expect(v59Run.compiled.featureFlags).toEqual(defaultBaynFeatureFlags)
    if (v59Run.document.strategyDecision?.schemaVersion === 'bayn.jev-entry-target.v7') {
      expect(v59Run.document.strategyDecision.featureFlags).toBeUndefined()
    }
    verifyColdReplay(v59Run.document, v59Fixture.protocol)
  })

  test('v61 admits normalized 210bp sizing and observed ranking under V8 sandbox Execution authority and fails closed on faults', async () => {
    const v61Fixture = makeAdmissionFixture(candidateJevProtocolV61Document)
    const v61Policy = Result.getOrThrow(
      strategyExecutionRiskPolicy(v61Fixture.accountId, v61Fixture.strategy, BrokerEnvironment.Sandbox),
    )
    expect(v61Policy.schemaVersion).toBe('bayn.execution-risk-policy.v8')

    const offRun = Result.getOrThrow(
      await runAdmissionPipeline({
        fixture: v61Fixture,
        policy: v61Policy,
        featureFlagsLayer: BaynFeatureFlagsLive(fliptConfig, makeControlledFliptTransport(false, false).transport),
      }),
    )
    expect(offRun.compiled.featureFlags).toEqual({
      xenonTripleRisk: true,
      xenonObservedRanking: false,
    })

    const onFlipt = makeControlledFliptTransport(false, true)
    const onRun = Result.getOrThrow(
      await runAdmissionPipeline({
        fixture: v61Fixture,
        policy: v61Policy,
        featureFlagsLayer: BaynFeatureFlagsLive(fliptConfig, onFlipt.transport),
      }),
    )
    expect(onFlipt.calls).toHaveLength(1)
    expect(onRun.compiled.featureFlags).toEqual({
      xenonTripleRisk: true,
      xenonObservedRanking: true,
    })
    if (onRun.document.strategyDecision?.schemaVersion === 'bayn.jev-entry-target.v7') {
      expect(onRun.document.strategyDecision.featureFlags).toEqual({
        schemaVersion: entryFeatureFlagsVersion,
        xenonTripleRisk: true,
        xenonObservedRanking: true,
      })
      const obsProtocol = onRun.document.strategyDecision.evidence.observation.protocol
      expect(obsProtocol.schemaVersion).toBe('bayn.jev.protocol.v61')
      expect('equityPolicyHash' in obsProtocol ? obsProtocol.equityPolicyHash : undefined).toBe(v61EquityPolicyHash)
    } else {
      throw new Error('expected bayn.jev-entry-target.v7 decision')
    }
    const wire = verifyColdReplay(onRun.document, v61Fixture.protocol)
    const tampered = structuredClone(wire) as Record<string, Record<string, Record<string, unknown>>>
    tampered['strategyDecision']!['featureFlags']!['xenonObservedRanking'] = false
    expect(Result.isFailure(decodeRegisteredJevExecutionDecisionDocument(tampered, v61Fixture.protocol))).toBe(true)

    const errRun = Result.getOrThrow(
      await runAdmissionPipeline({
        fixture: v61Fixture,
        policy: v61Policy,
        featureFlagsLayer: BaynFeatureFlagsLive(fliptConfig, () => Promise.reject(new Error('flipt unavailable'))),
      }),
    )
    expect(errRun.compiled.featureFlags).toEqual({
      xenonTripleRisk: true,
      xenonObservedRanking: false,
    })
    verifyColdReplay(errRun.document, v61Fixture.protocol)
  })

  test('never promotes V60 + V8 entries without verified Execution authority and matching account binding', async () => {
    const fixture = makeAdmissionFixture(candidateJevProtocolV60Document)
    const policy = Result.getOrThrow(
      strategyExecutionRiskPolicy(fixture.accountId, fixture.strategy, BrokerEnvironment.Sandbox),
    )
    expect(policy.schemaVersion).toBe('bayn.execution-risk-policy.v8')

    const validRec = fixture.makeReconciliation(fixture.observedAt)
    const otherAccountId = '00000000-0000-4000-8000-000000000099'
    const baseBrokerReads = shortEntryBrokerReads(validRec.brokerState.account, fixture.observedAt)
    const brokerReadService = {
      ...baseBrokerReads,
      marketCalendar: (query: Parameters<BrokerRead['Service']['marketCalendar']>[0]) =>
        Effect.succeed({
          value: fixture.calendar,
          evidence: {
            requestId: 'cal-fixture-entitlement',
            status: 200,
            contentHash: 'f'.repeat(64),
            observedAt: fixture.observedAt,
            query,
          },
        }),
    } as unknown as BrokerRead['Service']

    const jevHttpClient = HttpClient.make((request) =>
      Effect.gen(function* () {
        if (request.body._tag !== 'Uint8Array') throw new Error('Expected Uint8Array body')
        const raw =
          request.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(request.body.body) : request.body.body
        const parsed = JSON.parse(Buffer.from(raw).toString('utf8')) as V59XenonJevRequest
        yield* TestClock.adjust('10 millis')
        return HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify(makeV59Response(parsed)), { status: 200 }),
        )
      }),
    )

    const cases: readonly {
      readonly label: string
      readonly requiredAuthority: Authority.Observe | Authority.Execution
      readonly authorityGenerationHash?: string
      readonly mutateRec?: (rec: ReconciliationPassResult) => ReconciliationPassResult
      readonly mutatePortfolioAccountId?: string
    }[] = [
      {
        label: 'OBSERVE requiredAuthority with OBSERVE authority',
        requiredAuthority: Authority.Observe,
        mutateRec: (rec) => {
          if (rec.riskContext.authority === null) throw new Error('expected authority')
          return {
            ...rec,
            riskContext: {
              ...rec.riskContext,
              authority: {
                ...rec.riskContext.authority,
                maximum: Authority.Observe,
                effective: Authority.Observe,
              },
            },
          }
        },
      },
      {
        label: 'OBSERVE requiredAuthority even with Execution authority',
        requiredAuthority: Authority.Observe,
      },
      {
        label: 'missing reconciliation authority',
        requiredAuthority: Authority.Execution,
        mutateRec: (rec) => ({
          ...rec,
          riskContext: {
            ...rec.riskContext,
            authority: null,
            authorityObservedAt: null,
          },
        }),
      },
      {
        label: 'degraded effective authority',
        requiredAuthority: Authority.Execution,
        mutateRec: (rec) => {
          if (rec.riskContext.authority === null) throw new Error('expected authority')
          return {
            ...rec,
            riskContext: {
              ...rec.riskContext,
              authority: {
                ...rec.riskContext.authority,
                maximum: Authority.Execution,
                effective: Authority.Observe,
              },
            },
          }
        },
      },
      {
        label: 'wrong authorityGenerationHash',
        requiredAuthority: Authority.Execution,
        authorityGenerationHash: 'd'.repeat(64),
      },
      {
        label: 'mismatched reconciliation account',
        requiredAuthority: Authority.Execution,
        mutateRec: (rec) => ({
          ...rec,
          brokerState: {
            ...rec.brokerState,
            account: { ...rec.brokerState.account, accountId: otherAccountId },
          },
        }),
      },
      {
        label: 'mismatched portfolio account',
        requiredAuthority: Authority.Execution,
        mutatePortfolioAccountId: otherAccountId,
      },
    ]

    for (const testCase of cases) {
      const storedBatches = new Map<string, JevBatchEvidence>()
      const capturedFlags: unknown[] = []
      const flipt = makeControlledFliptTransport(true, true)
      const batchStore: JevBatchStore['Service'] = {
        read: (batchId) => Effect.succeed(storedBatches.get(batchId) ?? null),
        pending: () => Effect.succeed([]),
        begin: (batch) =>
          Effect.gen(function* () {
            const claimedAt = new Date(yield* Clock.currentTimeMillis).toISOString()
            const dispatches = batch.plan.candidates
              .filter((candidate) => candidate.status === 'REQUESTED')
              .map((candidate) => Result.getOrThrow(makeJevDispatch({ request: candidate.request, claimedAt })))
            const evidence = retainJevBatchPreparation({ plan: batch.plan, result: null }, batch)
            storedBatches.set(batch.plan.batchId, evidence)
            return { ...evidence, dispatches, admissionKind: 'ClaimedForLocalEvaluation' as const }
          }),
        finish: () => Effect.die('unexpected finish'),
        complete: (plan, _obs, result) =>
          Effect.sync(() => {
            const started = storedBatches.get(plan.batchId)
            const prepared = started && retainedJevBatchPreparation(started)
            if (!prepared) throw new Error('Expected the admitted batch')
            const evidence = retainJevBatchPreparation({ plan, result }, prepared)
            storedBatches.set(plan.batchId, evidence)
            return evidence
          }),
      }
      const workStore: JevInferenceWorkStore['Service'] = {
        pending: () => Effect.succeed([]),
        settleExpired: () => Effect.succeed({ sealed: 0, failed: 0, remaining: false }),
        read: () => Effect.succeed(null),
        claim: () => Effect.die('unexpected claim'),
        resume: () => Effect.succeed(null),
      }
      const layers = Layer.mergeAll(
        Logger.layer([]),
        entryInferenceFixtureLayer,
        BaynFeatureFlagsLive(fliptConfig, flipt.transport),
        Layer.succeed(BrokerRead, brokerReadService),
        Layer.succeed(XenonHistorySource, { load: () => Effect.succeed(fixture.xenonHistory) }),
        Layer.succeed(CandidateObservationStore, {
          record: () => Effect.void,
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
        }),
        Layer.succeed(JevEvaluationStore, {
          read: () => Effect.succeed(null),
          abandon: () => Effect.die('unused'),
          recordAll: () => Effect.succeed(new Map()),
        }),
        Layer.succeed(JevBatchStore, batchStore),
        Layer.succeed(JevInferenceWorkStore, workStore),
        JevClientLive(Redacted.make('test-key-never-logged'), 10_000).pipe(
          Layer.provide(Layer.succeed(HttpClient.HttpClient, jevHttpClient)),
        ),
        Layer.succeed(DecisionConstruction, {
          observe: constructObserveShadowDecision,
          execution: constructExecutionDecision,
        }),
      )
      const validInput = {
        authorityGenerationHash: 'b'.repeat(64),
        cycle: fixture.cycle,
        executionModel: fixture.protocol.executionModel,
        policy,
        strategy: fixture.strategy,
        reconcile: Effect.succeed(fixture.makeReconciliation(fixture.observedAt)),
        reconcileForPricing: () =>
          Effect.gen(function* () {
            yield* TestClock.adjust('10 millis')
            const nowMs = yield* Clock.currentTimeMillis
            const at = new Date(nowMs).toISOString()
            return { reconciliation: fixture.makeReconciliation(at), freshUntil: nowMs + 30_000 }
          }),
        intradayMarketData: {
          check: Effect.void,
          loadSnapshot: (query: IntradaySnapshotQuery) =>
            Clock.currentTimeMillis.pipe(
              Effect.map((nowMs) =>
                query.purpose === IntradaySnapshotPurpose.EntryPricing
                  ? fixture.makePricingSnapshot(query.symbols ?? query.universe, new Date(nowMs).toISOString())
                  : fixture.snapshot,
              ),
            ),
          verifyReference: () => Effect.die('unused'),
        },
      }
      const outcome = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(fixture.observedAtMs)
          const prep = yield* Effect.fromResult(prepareObserveDecisionReads(validInput))
          const read = yield* readObserveDecisionFacts(validInput, prep, Authority.Execution)
          const sessionBinding = yield* Effect.fromResult(prepareExecutionSessionBinding(validInput, read.facts))
          const mutatedRec = testCase.mutateRec
            ? testCase.mutateRec(read.facts.reconciliation)
            : read.facts.reconciliation
          const mutatedFacts = { ...read.facts, reconciliation: mutatedRec }
          const mutatedPortfolio =
            testCase.mutatePortfolioAccountId === undefined
              ? read.portfolio
              : {
                  ...read.portfolio,
                  brokerState: {
                    ...read.portfolio.brokerState,
                    account: {
                      ...read.portfolio.brokerState.account,
                      accountId: testCase.mutatePortfolioAccountId,
                    },
                  },
                }
          const compileInput = {
            ...validInput,
            ...(testCase.authorityGenerationHash === undefined
              ? {}
              : { authorityGenerationHash: testCase.authorityGenerationHash }),
          }
          return yield* compileObserveStrategyDecision(
            compileInput,
            mutatedFacts,
            sessionBinding,
            testCase.requiredAuthority,
            mutatedPortfolio,
            (context) => {
              capturedFlags.push(context.featureFlags)
              return observeNativeEntry(context)
            },
          )
        }).pipe(Effect.result, Effect.provide(layers), Effect.provide(TestClock.layer())),
      )
      expect(capturedFlags, testCase.label).toEqual([defaultBaynFeatureFlags])
      if (Result.isSuccess(outcome)) {
        const { compiled } = outcome.success
        expect(compiled.featureFlags, testCase.label).toEqual(defaultBaynFeatureFlags)
        if (compiled.decision.schemaVersion === 'bayn.jev-entry-target.v7') {
          expect(compiled.decision.featureFlags, testCase.label).toBeUndefined()
        }
      } else {
        expect(outcome.failure._tag, testCase.label).toBe(
          testCase.mutatePortfolioAccountId === undefined ? 'ObserveDecisionCompositionFailure' : 'OperationalError',
        )
      }
    }
  })
})
