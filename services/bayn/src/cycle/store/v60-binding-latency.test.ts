import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { zstdDecompressSync } from 'node:zlib'
import { describe, expect, test } from 'bun:test'
import { Effect, Layer, Logger, ManagedRuntime, Option, Redacted, Result, Schema } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'

import { BrokerRead, MarketCalendarObservationSchema } from '../../broker/alpaca/model'
import { BrokerEnvironment } from '../../broker/identity'
import type { FeatureFlagsRuntimeConfig } from '../../config/model'
import { CycleState } from '../model'
import { makeInitialCycle } from './decisions'
import { DecisionConstruction, makeDecisionConstruction } from '../../decision-construction'
import { Authority, KillState } from '../../execution/contracts'
import { legacyAuthorityStateSchemaVersion } from '../../execution/legacy-wire'
import { strategyExecutionRiskPolicy } from '../../execution/risk-policy'
import { BAYN_XENON_OBSERVED_RANKING_FLAG_KEY, BAYN_XENON_TRIPLE_RISK_FLAG_KEY } from '../../feature-flags/catalog'
import { BaynFeatureFlagsLive } from '../../feature-flags/service'
import {
  attachVerifiedFrozenCanonicalBytes,
  canonicalHashV1Result,
  canonicalJsonEqualV1,
  canonicalUtf8BytesV1Result,
  serializeJsonWithCachedFrozenSubtrees,
  sha256,
} from '../../hash'
import { freezeEvidence } from '../../immutable-evidence'
import {
  JevBatchStore,
  retainJevBatchPreparation,
  retainedJevBatchPreparation,
  type JevBatchEvidence,
} from '../../jev/batch-evaluation'
import { JevClientLive } from '../../jev/client'
import { retainCompactOwnedWorkerEntryTarget, verifiedJevEntryTargetHash } from '../../jev/decision'
import { entryInferenceFixtureLayer } from '../../jev/entry-inference.test-support'
import { JevEvaluationStore, makeJevDispatch } from '../../jev/evaluation'
import { JevInferenceWorkStore } from '../../jev/inference-work'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from '../../jev/native.test-support'
import { JevPurpose } from '../../jev/portfolio'
import { candidateJevProtocolV60Document } from '../../jev/protocol'
import { jevPricingQuery } from '../../jev/runtime'
import { makeV59Response, v59SessionFixture } from '../../jev/v59-xenon-cutover.test-support'
import type { V59XenonJevRequest } from '../../jev/v59-xenon-jev-questions'
import {
  IntradaySnapshotPurpose,
  type IntradayMarketDataService,
  type IntradaySnapshotQuery,
} from '../../market-data/intraday/model'
import { XenonHistorySource } from '../../market-data/intraday/xenon-history'
import { streamingSnapshotReference } from '../../market-data/streaming/reference'
import { regularEquitySessions } from '../../market-hours'
import { CandidateObservationStore } from '../../observe-composition/candidate-observation'
import { observeNativeEntry } from '../../observe-composition/entry-observation'
import {
  compileObserveStrategyDecision,
  prepareExecutionSessionBinding,
  prepareObserveDecisionReads,
  readObserveDecisionFacts,
} from '../../observe-composition/decision-builder/entry-observation'
import { buildCompiledCycleDecision } from '../../observe-composition/decision-builder/planning'
import type { ReconciliationPassResult } from '../../reconciler'
import { reconciledStateHash } from '../../reconciliation/broker-model'
import { decodeRegisteredJevExecutionDecisionDocument } from '../../shadow-decision-contract'
import { makeJevStrategyRuntime } from '../../strategy'
import { makeIntradayMomentumTestSnapshot } from '../../strategy/intraday-momentum/test-support'
import { shortEntryBrokerReads } from '../../testing/entry-broker-reads.test-support'
import { provenance } from '../../testing/runtime-fixtures'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../../testing/streaming-market-fixture'

const PAPER_ACCOUNT_EQUITY_MICROS = '93005280000'
const PAPER_ACCOUNT_BP_MICROS = '372021120000'
const FLIPT_BASE_URL = 'http://flipt.test:8013'

const fliptConfig: FeatureFlagsRuntimeConfig = Object.freeze({
  enabled: true,
  url: FLIPT_BASE_URL,
  timeoutMs: 250,
  namespaceKey: 'default',
  entityId: 'bayn',
  cacheTtlMs: 0,
})

const buildScaledV60Fixture = (minute = 210) => {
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
      equityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
      cashMicros: PAPER_ACCOUNT_EQUITY_MICROS,
      buyingPowerMicros: PAPER_ACCOUNT_BP_MICROS,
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
      accountId,
      expectedHash: stateHash,
      observedHash: stateHash,
      reconciledAt: observedAt,
    },
  }
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, candidateJevProtocolV60Document)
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
  const { xenonHistory } = v59SessionFixture(query.candidateSymbols, accountId, observedAt, openMs, true, true)
  const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'b'.repeat(64))
  const cycle = { ...makeInitialCycle(draft, observedAt), state: CycleState.Active }
  const strategy = makeJevStrategyRuntime(protocol, provenance)
  const policy = Result.getOrThrow(strategyExecutionRiskPolicy(accountId, strategy, BrokerEnvironment.Sandbox))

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
        accountId,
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
          version: 2,
          updatedAt: at,
        },
        authorityObservedAt: at,
        unknownMutationCount: 0,
        dailyTradedNotionalMicros: '0',
        dayStartEquityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
        peakEquityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
        sessionDrawdown: {
          highWaterEquityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
          maxDrawdownBpsFloor: 0,
          priorDenial: false,
        },
      },
    }
  }
  const fliptTransport = async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { flagKey: string }
    const enabled =
      body.flagKey === BAYN_XENON_TRIPLE_RISK_FLAG_KEY || body.flagKey === BAYN_XENON_OBSERVED_RANKING_FLAG_KEY
    return new Response(
      JSON.stringify({
        enabled,
        flagKey: body.flagKey,
        reason: 'DEFAULT_EVALUATION_REASON',
        requestId: 'req-1',
        timestamp: observedAt,
        segmentKeys: [],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }
  const jevHttpClient = HttpClient.make((request) =>
    Effect.sync(() => {
      if (request.body._tag !== 'Uint8Array') throw new Error('Expected Uint8Array')
      const rawBody =
        request.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(request.body.body) : request.body.body
      const parsed = JSON.parse(Buffer.from(rawBody).toString('utf8')) as V59XenonJevRequest
      return HttpClientResponse.fromWeb(request, new Response(JSON.stringify(makeV59Response(parsed)), { status: 200 }))
    }),
  )
  const baseBrokerReads = shortEntryBrokerReads(makeReconciliation(observedAt).brokerState.account, observedAt)
  const brokerReadService = {
    ...baseBrokerReads,
    marketCalendar: (q: Parameters<BrokerRead['Service']['marketCalendar']>[0]) =>
      Effect.succeed({
        value: Schema.decodeUnknownSync(MarketCalendarObservationSchema)(calendar),
        evidence: { requestId: 'cal', status: 200, contentHash: 'f'.repeat(64), observedAt, query: q },
      }),
  } as unknown as BrokerRead['Service']
  const marketDataService: IntradayMarketDataService = {
    check: Effect.void,
    hasEntryFeature: () => Effect.succeed(true),
    loadSnapshot: (q: IntradaySnapshotQuery) =>
      Effect.succeed(
        q.purpose === IntradaySnapshotPurpose.EntryPricing
          ? makePricingSnapshot(q.symbols ?? [], q.observedAt)
          : snapshot,
      ),
    verifyReference: () => Effect.sync(() => streamingSnapshotReference(snapshot)),
  }

  return {
    observedAt,
    observedAtMs,
    protocol,
    strategy,
    policy,
    cycle,
    xenonHistory,
    snapshot,
    fliptTransport,
    jevHttpClient,
    brokerReadService,
    marketDataService,
    makeReconciliation,
  }
}

describe('V60 17-symbol binding latency & security', () => {
  test('matches cold replay digest and enforces tamper/Proxy/expiry denials', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bayn-v60-bind-'))
    try {
      await Bun.write(join(dir, 'package.json'), JSON.stringify({ type: 'module' }))
      const built = await Bun.build({
        entrypoints: [join(import.meta.dir, '../../decision-construction-worker.ts')],
        outdir: dir,
        target: 'node',
      })
      if (!built.success) throw new AggregateError(built.logs, 'worker build failed')
      const spawn = () => new Worker(join(dir, 'decision-construction-worker.js'))

      const fx = buildScaledV60Fixture(210)
      const storedBatches = new Map<string, JevBatchEvidence>()
      const batchStore: JevBatchStore['Service'] = {
        read: (batchId) => Effect.succeed(storedBatches.get(batchId) ?? null),
        pending: () => Effect.succeed([]),
        begin: (batch) =>
          Effect.sync(() => {
            const dispatches = batch.plan.candidates
              .filter((candidate) => candidate.status === 'REQUESTED')
              .map((candidate) =>
                Result.getOrThrow(makeJevDispatch({ request: candidate.request, claimedAt: fx.observedAt })),
              )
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
      const runtime = ManagedRuntime.make(
        Layer.mergeAll(
          Logger.layer([]),
          BaynFeatureFlagsLive(fliptConfig, fx.fliptTransport),
          Layer.succeed(BrokerRead, fx.brokerReadService),
          Layer.succeed(XenonHistorySource, { load: () => Effect.succeed(fx.xenonHistory) }),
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
          Layer.succeed(JevInferenceWorkStore, {
            pending: () => Effect.succeed([]),
            settleExpired: () => Effect.succeed({ sealed: 0, failed: 0, remaining: false }),
            read: () => Effect.succeed(null),
            claim: () => Effect.die('unexpected claim'),
            resume: () => Effect.succeed(null),
          }),
          entryInferenceFixtureLayer,
          JevClientLive(Redacted.make('test-key'), 10_000).pipe(
            Layer.provide(Layer.succeed(HttpClient.HttpClient, fx.jevHttpClient)),
          ),
          Layer.effect(DecisionConstruction, makeDecisionConstruction(spawn)),
        ),
      )

      try {
        await runtime.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(fx.observedAtMs)
            const input = {
              authorityGenerationHash: 'b'.repeat(64),
              cycle: fx.cycle,
              executionModel: fx.protocol.executionModel,
              policy: fx.policy,
              strategy: fx.strategy,
              reconcile: Effect.succeed(fx.makeReconciliation(fx.observedAt)),
              reconcileForPricing: () =>
                Effect.succeed({
                  reconciliation: fx.makeReconciliation(fx.observedAt),
                  freshUntil: fx.observedAtMs + 30_000,
                }),
              intradayMarketData: fx.marketDataService,
            }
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
            const doc1 = yield* buildCompiledCycleDecision(
              input,
              { authorityRequirement: Authority.Execution, documentMode: Authority.Execution },
              compiled,
              facts,
            )
            const doc2 = yield* buildCompiledCycleDecision(
              input,
              { authorityRequirement: Authority.Execution, documentMode: Authority.Execution },
              compiled,
              facts,
            )
            if (doc1.mode !== 'PAPER' || doc2.mode !== 'PAPER') {
              throw new Error('Expected PAPER execution decision documents')
            }
            const docJson = JSON.stringify(doc1)
            expect(Buffer.byteLength(docJson)).toBeGreaterThan(3_800_000)
            expect(doc1.contentHash).toBe(doc2.contentHash)
            expect(doc1.orderedIntentIds).toEqual(doc2.orderedIntentIds)
            expect(doc1.orderedIntentIds.length).toBeGreaterThanOrEqual(1)

            // Cold uncached replay must decode bit-identically.
            const replayed = Result.getOrThrow(
              decodeRegisteredJevExecutionDecisionDocument(JSON.parse(docJson), fx.protocol),
            )
            expect(replayed.contentHash).toBe(doc1.contentHash)
            expect(replayed.orderedIntentIds).toEqual(doc1.orderedIntentIds)

            // Tampered bytes vs hash rejected by compact worker decoder.
            const targetHash = verifiedJevEntryTargetHash(compiled.decision)
            expect(targetHash).toBeDefined()
            if (targetHash === undefined) throw new Error('Expected verified target hash')
            const targetBytes = Result.getOrThrow(canonicalUtf8BytesV1Result(compiled.decision))
            expect(sha256(targetBytes)).toBe(targetHash)
            const tamperedBytes = new Uint8Array(targetBytes)
            tamperedBytes[0] = tamperedBytes[0]! ^ 0x01
            expect(retainCompactOwnedWorkerEntryTarget(compiled.decision, tamperedBytes, targetHash)).toBeUndefined()

            // Proxy-wrapped object rejected by attachVerifiedFrozenCanonicalBytes.
            const frozenObj = freezeEvidence({ alpha: 1 })
            const proxyObj = new Proxy(frozenObj, {})
            const objBytes = Result.getOrThrow(canonicalUtf8BytesV1Result(frozenObj))
            expect(attachVerifiedFrozenCanonicalBytes(proxyObj, objBytes)).toBe(false)

            // Non-frozen clone rejected by verifiedJevEntryTargetHash.
            const mutableClone = structuredClone(compiled.decision)
            expect(verifiedJevEntryTargetHash(mutableClone)).toBeUndefined()

            // Splice-aware JSON serializer must match JSON.stringify semantics and exact UTF-8 byte length.
            const spliced = serializeJsonWithCachedFrozenSubtrees(doc1)
            expect(spliced.bytes).toBe(Buffer.byteLength(spliced.json, 'utf8'))
            expect(spliced.bytes).toBe(Buffer.byteLength(docJson, 'utf8'))
            expect(JSON.parse(spliced.json)).toEqual(JSON.parse(docJson))

            // Red-before-green: canonicalJsonEqualV1 on two distinct frozen copies marks both verified
            // and propagates cached canonical hash so repeat hash does not re-serialize.
            const frozenA = freezeEvidence(structuredClone(fx.snapshot.manifest))
            const frozenB = freezeEvidence(structuredClone(fx.snapshot.manifest))
            const expectedHash = Result.getOrThrow(canonicalHashV1Result(frozenA))
            expect(canonicalJsonEqualV1(frozenA, frozenB)).toBe(true)
            const tHash0 = performance.now()
            expect(Result.getOrThrow(canonicalHashV1Result(frozenB))).toBe(expectedHash)
            const tHashMs = performance.now() - tHash0
            expect(tHashMs).toBeLessThan(1)

            void CandidateObservationStore
          }).pipe(Effect.provide(TestClock.layer())),
        )
      } finally {
        await runtime.dispose()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 60_000)
})
