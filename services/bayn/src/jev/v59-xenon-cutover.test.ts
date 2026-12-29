import { describe, expect, test } from 'bun:test'
import { Clock, Effect, Layer, Option, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { prepareOpeningHedge, replayOpeningHedge } from '../../tools/jev/opening-hedge'
import { makeInitialCycle } from '../cycle/store/decisions'
import { prepareObservePlanner } from '../observe-composition/decision-builder'
import { matchedCommittedTargetFixture } from '../intraday-replay/matched-entry.test-support'
import { decodeExecutionDecisionDocument } from '../shadow-decision-contract'
import {
  recordedPlanMatches,
  streamingPricingEvidenceIssues,
} from '../shadow-decision-contract/streaming-pricing-verification'
import { decodeTargetPlanResult, planTargets, TargetPlanReason, TargetPlanStatus } from '../target-planner'
import { BrokerEnvironment } from '../broker/identity'
import { makeRuntimeProvenanceResult } from '../contracts'
import { OrderSide, OrderStatus, OrderType } from '../execution/contracts'
import { equityShortIsEligible } from '../execution/equity-short'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { canonicalHashV1Result } from '../hash'
import { regularEquitySessions } from '../market-hours'
import { CandidateObservationStore } from '../observe-composition/candidate-observation'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { activeStrategyName, makeJevStrategyRuntime } from '../strategy'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { provenance } from '../testing/runtime-fixtures'
import {
  JevCandidatePlanStatus,
  JevCandidateResultStatus,
  JevEntryExclusion,
  makeJevBatchResult,
  usableEntryBatchInferences,
} from './batch'
import { JevClient } from './client'
import { JevFailure } from './contract'
import {
  decideJevEntry,
  decideJevEntryWithPostInferencePolicy,
  isOwnedJevEntryTarget,
  selectJevEntryCandidates,
} from './decision'
import { entryInferenceFixtureLayer } from './entry-inference.test-support'
import { compositeReversalDriftShadowCandidate, v59EvidenceDriftP2ReversalShadowCandidate } from './entry-invalidation'
import { makeJevEvaluationReceipt, JevOutcome } from './evidence'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, makeOwnedJevObservation, ownJevObservation } from './observation'
import { fundObservedOpening, planObservedOpening } from './observed-opening'
import { JevPurpose, decodeJevPortfolio } from './portfolio'
import {
  candidateJevProtocolV58Document,
  candidateJevProtocolV58Identity,
  candidateJevProtocolV59Document,
  candidateJevProtocolV59Identity,
  decodeJevProtocol,
  jevBehaviorHash,
  retainedVetoV59Document,
  v58EquityPolicyHash,
  v59EquityPolicyHash,
} from './protocol'
import { JevResolutionStatus, makeJevResolution } from './resolution'
import {
  compareJevEntryWithEvidenceShadow,
  compileJevEntry,
  jevPricingQuery,
  loadNativeEntryObservation,
} from './runtime'
import { entryCapacity } from './entry-capacity'
import { selectFundedXenonBasket } from './xenon-basket'
import {
  prepareJevTradingSignalBatch,
  reproduceJevRequestFromObservation,
  reproduceJevTradingSignalBatch,
  reproduceJevTradingSignalBatchEvidence,
} from './trading-signals'
import {
  lintV59XenonJevRequest,
  v59P2SingleLegSelectionPolicyHash,
  v59XenonJevPolicyHash,
  type V59XenonJevRequest,
  type V59XenonJevResponse,
} from './v59-xenon-jev-questions'
import { evaluateXenonGraceAntiChaseGuard, XENON_V59_GRACE_ANTI_CHASE_MAX_DRIFT_BPS } from './xenon-orders'
import { isRollingXenonMinute } from '../strategy/xenon-intraday-core/policy'
import {
  evaluateXenonPlanWithFullBasket,
  originatingXenonDecisionMinute,
  xenonEntryOrdersWithFeatures,
} from './xenon-signals'
import { JevBatchPlanVersion } from './batch'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'

const makeV59Fixture = (options?: {
  readonly protocolDocument?: typeof candidateJevProtocolV59Document
  readonly blockedOpening?: boolean
  readonly staleQuote?: string
  readonly missingQuote?: string
  readonly stoppedShort?: string
  readonly quoteOverrides?: Record<string, { bidPrice?: number; askPrice?: number; bidSize?: number; askSize?: number }>
  readonly previousBucket?: boolean
  readonly minute?: number
  readonly shortAllowed?: boolean
  readonly bidSize?: number
  readonly barVolume?: number
  readonly spreadFactor?: number
  readonly wideQuoteSymbol?: string
  readonly trending?: boolean
  readonly filledSymbol?: string
  readonly filledShares?: bigint
  readonly filledSide?: 'LONG' | 'SHORT'
}) => {
  const minute = options?.minute ?? 1
  const document = options?.protocolDocument ?? candidateJevProtocolV59Document
  const origin = originatingXenonDecisionMinute(minute, 2, document) ?? minute
  const shortAllowed = options?.shortAllowed ?? true
  const bidSize = options?.bidSize ?? 1_000
  const trending = options?.trending ?? true
  const { calendar, sessionDate } = streamingFixtureRequest()
  const open = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!.openAt
  const openMs = Date.parse(open)
  const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
  let portfolio = xenonOpeningPortfolioAt(observedAt, options)
  const accountId = portfolio.brokerState.account.accountId
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, document)
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    query,
    perSymbol((sym) => (options?.wideQuoteSymbol === sym ? (options.spreadFactor ?? 0.008) : 0.002)),
    100,
    perSymbol(() => bidSize),
  )
  const { snapshot, query: signalQuery } = streamingFixtureFromRaw(
    {
      ...raw,
      quotes: raw.quotes
        .filter((q) => q.symbol !== options?.missingQuote)
        .map((quote) => ({
          ...quote,
          ...options?.quoteOverrides?.[quote.symbol],
          ...(quote.symbol === options?.staleQuote
            ? { eventAt: new Date(Date.parse(observedAt) - 60_000).toISOString() }
            : {}),
        })),
      trades: options?.previousBucket
        ? [
            ...raw.trades.map((trade) => ({
              ...trade,
              eventAt: new Date(Date.parse(observedAt) - 3_000).toISOString(),
              ingestedAt: new Date(Date.parse(observedAt) - 3_000).toISOString(),
            })),
            ...raw.trades.map((trade) => ({
              ...trade,
              sourceOffset: String(Number(trade.sourceOffset) + raw.trades.length),
            })),
          ]
        : raw.trades.map((trade) => {
            if (!options?.blockedOpening) return trade
            if (trade.symbol === 'NFLX') return { ...trade, price: 60.03 }
            if (trade.symbol === 'TSLA') return { ...trade, price: 395.56 }
            return trade
          }),
      bars: raw.bars.map((bar) => ({
        ...bar,
        close: Date.parse(bar.eventAt) === openMs + (origin - 30) * 60_000 ? 100 : 100.2,
        ...(options?.blockedOpening && bar.symbol === 'NFLX'
          ? { open: 60.1, high: 60.3, low: 59.8, close: 60.03, vwap: 60.03 }
          : {}),
        ...(options?.blockedOpening && bar.symbol === 'TSLA'
          ? { open: 395.56, high: 395.6, low: 395.1, close: 395.56, vwap: 395.56 }
          : {}),
        ...(options?.blockedOpening && bar.symbol === 'AMZN' ? { open: 100.1 } : {}),
        ...(options?.barVolume === undefined ? {} : { volume: options.barVolume }),
      })),
    },
    query,
  )
  const { xenonHistory, equityShortEligibility } = v59SessionFixture(
    query.candidateSymbols,
    accountId,
    observedAt,
    openMs,
    shortAllowed,
    trending,
  )
  const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
  if (options?.stoppedShort !== undefined)
    portfolio = Result.getOrThrow(
      decodeJevPortfolio({
        ...portfolio,
        sessionStoppedSides: [{ symbol: options.stoppedShort, side: 'SHORT', stoppedAt: observedAt }],
      }),
    )
  if (options?.blockedOpening) for (const day of xenonHistory) day.symbols['SMH'].rangeBps = 150
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      protocol,
      snapshot,
      xenonHistory,
      equityShortEligibility,
      ...(options?.filledSymbol === undefined ? {} : { xenonFilledSymbols: [options.filledSymbol] }),
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(observation.payload))
  return { snapshot, query: signalQuery, observation, owned, portfolio, protocol, draft, observedAt }
}

const runV59BatchWithStubClient = async (
  fixture: ReturnType<typeof makeV59Fixture>,
  respond: (
    symbol: string,
    request: V59XenonJevRequest,
  ) => Effect.Effect<V59XenonJevResponse, { readonly failure: JevFailure; readonly requestHash: string }>,
) => {
  const expiresAt = new Date(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs).toISOString()
  const prepared = Result.getOrThrow(prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8))
  const { plan } = prepared
  const requestByHash = new Map<string, { symbol: string; request: V59XenonJevRequest }>()
  let evaluateCalls = 0
  const client = Layer.succeed(JevClient, {
    evaluate: (req) =>
      Effect.gen(function* () {
        evaluateCalls += 1
        const requestHash = Result.getOrThrow(canonicalHashV1Result(req))
        const match = requestByHash.get(requestHash)
        const stateSymbol = (req as { state?: Record<string, unknown> }).state?.['symbol']
        const symbol = match?.symbol ?? (typeof stateSymbol === 'string' ? stateSymbol : '')
        const response = yield* respond(symbol, req as V59XenonJevRequest)
        const responseHash = Result.getOrThrow(canonicalHashV1Result(response))
        const now = yield* Clock.currentTimeMillis
        return {
          requestHash,
          responseHash,
          startedAt: new Date(now).toISOString(),
          completedAt: new Date(now + 100).toISOString(),
          response,
        }
      }) as ReturnType<JevClient['Service']['evaluate']>,
  })
  const env = Layer.mergeAll(entryInferenceFixtureLayer, client)
  const startedMs = Date.parse(fixture.observedAt)
  const candidates = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(startedMs)
      const out = []
      for (const candidate of plan.candidates) {
        if (candidate.status === JevCandidatePlanStatus.Excluded) {
          out.push({ status: JevCandidateResultStatus.Excluded as const, symbol: candidate.symbol })
          continue
        }
        const req = candidate.request
        const { buildV59XenonJevRequestFromEntryInput } = yield* Effect.promise(
          () => import('./v59-xenon-candidate-request'),
        )
        const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request))
        const v59Req = built.jevRequest as V59XenonJevRequest
        requestByHash.set(built.jevRequestHash, { symbol: candidate.symbol, request: v59Req })
        const startedAt = new Date(startedMs + 10).toISOString()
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
        const evalRes = yield* respond(candidate.symbol, v59Req).pipe(Effect.result)
        const completedAt = new Date(startedMs + 150).toISOString()
        const jev =
          evalRes._tag === 'Success'
            ? {
                status: 'RECEIVED' as const,
                inference: {
                  requestHash: built.jevRequestHash,
                  responseHash: Result.getOrThrow(canonicalHashV1Result(evalRes.success)),
                  startedAt: new Date(startedMs + 30).toISOString(),
                  completedAt: new Date(startedMs + 130).toISOString(),
                  response: evalRes.success,
                },
              }
            : {
                status: 'FAILED' as const,
                failure: evalRes.failure.failure,
                httpStatus: 503,
                responseHash: null,
                usage: null,
              }
        const receipt = Result.getOrThrow(
          makeJevEvaluationReceipt(req, {
            schemaVersion: 'bayn.jev-evaluation-receipt.v3',
            requestId: req.requestId,
            startedAt,
            completedAt,
            outcome: {
              status: JevOutcome.Completed,
              completion: { handoff, completedAt: new Date(startedMs + 140).toISOString(), jev },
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
        out.push({
          status: JevCandidateResultStatus.Resolved as const,
          symbol: candidate.symbol,
          requestId: req.requestId,
          receipt,
          resolution,
        })
      }
      return out
    }).pipe(Effect.provide(env), Effect.provide(TestClock.layer())),
  )
  void evaluateCalls
  const decidedAt = new Date(startedMs + 200).toISOString()
  const batchResult = Result.getOrThrow(
    makeJevBatchResult(plan, {
      schemaVersion: 'bayn.jev-batch-result.v1',
      batchId: plan.batchId,
      completedAt: decidedAt,
      candidates,
    }),
  )
  return { prepared, plan, batchResult, decidedAt }
}

describe('offline F1 hedge research', () => {
  // Preserve the two failed quotes from 2026-12-21 with synthetic, ranked bars.
  const blocked = () =>
    makeV59Fixture({
      barVolume: 5000,
      blockedOpening: true,
      quoteOverrides: {
        NFLX: { bidPrice: 58.71, askPrice: 61.35 },
        TSLA: { bidPrice: 381.13, askPrice: 410 },
      },
    })
  test('reproduces the missing short and selects the first funded replacement before Jev', async () => {
    const fixture = blocked()
    const { observation } = fixture
    const originalHashes = new Map<string, string>()
    const original = await runV59BatchWithStubClient(fixture, (symbol, request) => {
      originalHashes.set(symbol, Result.getOrThrow(canonicalHashV1Result(request)))
      return Effect.succeed(makeV59Response(request))
    })
    expect(original.plan.candidates.find((c) => c.symbol === 'NFLX')).toMatchObject({
      status: JevCandidatePlanStatus.Excluded,
      reason: JevEntryExclusion.DeterministicSignal,
    })
    expect(original.plan.candidates.find((c) => c.symbol === 'TSLA')).toMatchObject({
      status: JevCandidatePlanStatus.Excluded,
      reason: JevEntryExclusion.DeterministicSignal,
    })
    expect([...originalHashes.keys()].sort()).toEqual(['AMZN', 'NVDA', 'QQQ', 'SMH'])
    expect(
      Result.getOrThrow(
        decideJevEntry({
          observation: observation.payload,
          batchPlan: original.plan,
          batchResult: original.batchResult,
          decidedAt: original.decidedAt,
        }),
      ).selectedSymbols,
    ).toEqual(['AMZN'])
    const run = replayOpeningHedge(observation)
    expect(run.baseline.map((o) => o.symbol)).toEqual(['NFLX', 'NVDA', 'SMH', 'QQQ'])
    expect(run.baseline[0]).toMatchObject({ side: 'SHORT', tag: 'F1_MEGA_HEDGE' })
    expect(run.rejected).toEqual({ NFLX: 'spread', TSLA: 'spread' })
    expect(run.coverage).toEqual({ baseline: false, ranked: true })
    expect(run.requests.map((r) => r.symbol)).toEqual(['AMZN', 'NVDA', 'SMH', 'QQQ'])
    for (const { symbol, requestHash } of run.requests) expect(originalHashes.get(symbol)).toBe(requestHash)
    expect(run.selected).toBeNull()
    expect(run).toEqual(replayOpeningHedge(JSON.parse(JSON.stringify(observation))))
    expect(() => replayOpeningHedge({ ...observation, contentHash: '0'.repeat(64) })).toThrow(/hash/)
  })
  test('does not issue orphan requests if shorting or liquidity gates fail', () => {
    for (const fixture of [
      makeV59Fixture({ barVolume: 5000, shortAllowed: false }),
      makeV59Fixture({ barVolume: 1000 }),
    ]) {
      expect(replayOpeningHedge(fixture.observation).requests).toEqual([])
    }
  })
  test('keeps a recoverable wide quote and skips a missing, stale or empty quote', () => {
    const wide = { bidPrice: 99.8, askPrice: 100.6 }
    const recovered = makeV59Fixture({ barVolume: 5000, previousBucket: true, quoteOverrides: { AAPL: wide } })
    expect(replayOpeningHedge(recovered.observation).coverage).toEqual({ baseline: true, ranked: true })
    for (const options of [
      { missingQuote: 'AAPL' },
      { staleQuote: 'AAPL' },
      { stoppedShort: 'AAPL' },
      { quoteOverrides: { AAPL: { ...wide, askSize: 0 } } },
    ]) {
      const { observation } = makeV59Fixture({ barVolume: 5000, ...options })
      const replay = replayOpeningHedge(observation)
      expect(replay.hedge).toBe('AMZN')
      expect(replay.requests.map((r) => r.symbol)).not.toContain('AAPL')
    }
  })
  test('regression: pre-inference exclusions are never misattributed as Jev rejections', () => {
    const { observation, observedAt } = makeV59Fixture({
      barVolume: 5_000,
      wideQuoteSymbol: 'QQQ',
      spreadFactor: 0.012,
    })
    const prepared = prepareOpeningHedge(observation)
    expect(prepared.report.rejected['QQQ']).toBe('unfunded')
    const replayed = replayOpeningHedge({
      ...observation,
      inferences: prepared.requests.map(({ request, requestHash }) => {
        const response = makeV59Response(request)
        return {
          requestHash,
          response,
          responseHash: Result.getOrThrow(canonicalHashV1Result(response)),
          startedAt: observedAt,
          completedAt: observedAt,
        }
      }),
    })
    expect(replayed.rejected['QQQ']).toBe('unfunded')
    expect(replayed.rejections).not.toBeNull()
    expect(Object.hasOwn(replayed.rejections!, 'QQQ')).toBe(false)
    expect(replayed.selected?.symbol).toBe('AAPL')
  })

  test('rejects stale, corrupt and duplicate receipts', () => {
    const { observation, observedAt } = blocked()
    const { request, requestHash } = prepareOpeningHedge(observation).requests[0]
    const response = makeV59Response(request)
    const receipt = {
      requestHash,
      response,
      responseHash: Result.getOrThrow(canonicalHashV1Result(response)),
      startedAt: observedAt,
      completedAt: observedAt,
    }
    expect(() => replayOpeningHedge({ ...observation, inferences: [receipt, receipt] })).toThrow(/duplicate/)
    expect(() =>
      replayOpeningHedge({ ...observation, inferences: [{ ...receipt, responseHash: '0'.repeat(64) }] }),
    ).toThrow(/corrupt/)
    expect(() =>
      replayOpeningHedge({
        ...observation,
        inferences: [{ ...receipt, completedAt: new Date(Date.parse(observedAt) + 600_000).toISOString() }],
      }),
    ).toThrow(/validity/)
  })
  test('pins the partially filled short through restart and refuses mismatched signs', () => {
    for (const minute of [2, 3]) {
      const held = { minute, barVolume: 5000, filledSymbol: 'AMZN' } as const
      const { observation } = makeV59Fixture({ ...held, filledSide: 'SHORT' })
      const resumed = replayOpeningHedge(JSON.parse(JSON.stringify(observation)))
      expect(resumed.hedge).toBe('AMZN')
      expect(resumed.requests.map((r) => r.symbol)).toEqual(['NVDA', 'INTC', 'QQQ'])
      expect(replayOpeningHedge(makeV59Fixture({ ...held, filledSide: 'LONG' }).observation).requests).toEqual([])
    }
  })
  test('resumes a partially filled direction without duplicating the position', () => {
    const { observation } = makeV59Fixture({ minute: 2, barVolume: 5000, filledSymbol: 'NVDA', filledSide: 'LONG' })
    expect(replayOpeningHedge(observation).requests.map((r) => r.symbol)).toEqual(['AAPL'])
  })
  test('rechecks scaled hedge quantity after partner veto and never reranks on model veto', () => {
    const { observation, observedAt } = blocked()
    const prepared = prepareOpeningHedge(observation)
    const run = (veto?: string) =>
      replayOpeningHedge({
        ...observation,
        inferences: prepared.requests.map(({ symbol, request, requestHash }) => {
          const response = makeV59Response(request, symbol === veto ? { chartIdentifiable: 0.05 } : undefined)
          return {
            requestHash,
            response,
            responseHash: Result.getOrThrow(canonicalHashV1Result(response)),
            startedAt: observedAt,
            completedAt: observedAt,
          }
        }),
      })
    const all = run()
    const reduced = run('NVDA')
    expect(all.selected?.symbol).toBe('AMZN')
    expect(reduced.selected?.symbol).toBe('AMZN')
    const [hedge, ...directions] = all.baseline
    const total = directions.reduce((sum, o) => sum + o.notionalUsd, 0)
    const ratio = (total - directions[0].notionalUsd) / total
    // The short entry is clamped to the fixture's $100.19 displayed bid.
    expect(BigInt(all.selected!.maximumQuantityAtoms)).toBe(
      BigInt(Math.floor(hedge.notionalUsd / 100.19)) * 1_000_000_000n,
    )
    expect(BigInt(reduced.selected!.maximumQuantityAtoms)).toBe(
      BigInt(Math.floor((hedge.notionalUsd * ratio) / 100.19)) * 1_000_000_000n,
    )
    const veto = run('AMZN')
    expect(veto.selected).toBeNull()
    expect(veto.requests).toEqual(all.requests)
  })
})

describe('observation-only opening candidates', () => {
  const opening = (options: Parameters<typeof makeV59Fixture>[0] = {}) =>
    Result.getOrThrow(planObservedOpening(makeV59Fixture({ barVolume: 5000, ...options }).owned.verified))

  test('screens both sides before charts and rescales the funded short after partner veto', () => {
    const plan = opening({ missingQuote: 'AAPL', staleQuote: 'INTC' })
    expect(plan.hedge).toBe('AMZN')
    expect(plan.contexts.map((c) => c.order.symbol)).toEqual(['AMZN', 'NVDA', 'QQQ'])
    expect(plan.orders.map((o) => o.symbol)).toEqual(['AMZN', 'NVDA', 'QQQ'])
    const funded = Result.getOrThrow(fundObservedOpening(plan, new Set(['AMZN', 'NVDA']))).funded
    expect(funded.map((f) => f.order.symbol)).toEqual(['AMZN', 'NVDA'])
    expect(funded[0].quantityAtoms).toBe('110000000000')
    expect(Result.getOrThrow(fundObservedOpening(plan, new Set(['NVDA']))).funded).toEqual([])
    expect(Result.isFailure(fundObservedOpening(plan, new Set(['AAPL', 'NVDA'])))).toBe(true)
    expect(
      opening({ quoteOverrides: { NVDA: { bidSize: 0 }, INTC: { bidSize: 0 }, QQQ: { bidSize: 0 } } }).contexts,
    ).toEqual([])
  })
  test('refuses a basket that exceeds aggregate buying power even when each leg passes', () => {
    const plan = opening()
    expect(plan.contexts).toHaveLength(4)
    const result = Result.getOrThrow(fundObservedOpening(plan, new Set(plan.orders.map((o) => o.symbol))))
    expect(result.funded).toEqual([])
    expect(result.rejected['AAPL']).toBe('basket_capacity')
  })
  test('pins an existing partial hedge through grace without another request or allocation', () => {
    const plan = opening({ minute: 3, filledSymbol: 'AMZN', filledSide: 'SHORT' })
    expect(plan.hedge).toBe('AMZN')
    expect(plan.filledSymbols).toEqual(['AMZN'])
    expect(Result.getOrThrow(fundObservedOpening(plan, new Set(['NVDA']))).funded.map((f) => f.order.symbol)).toEqual([
      'NVDA',
    ])
    const wrong = opening({ minute: 3, filledSymbol: 'AMZN', filledSide: 'LONG' })
    expect(wrong.contexts).toEqual([])
    expect(wrong.orders).toEqual([])
    const overweight = opening({ minute: 3, filledSymbol: 'AMZN', filledSide: 'SHORT', filledShares: 800n })
    const blocked = Result.getOrThrow(fundObservedOpening(overweight, new Set(['NVDA'])))
    expect(blocked.funded).toEqual([])
    expect(blocked.rejected['NVDA']).toBe('hedge_does_not_reduce_net')
  })
  test('only funds paired F3 opening legs and keeps subsequent windows out of opening observation', () => {
    const f3 = opening({ trending: false })
    expect(f3.hedge).toBeNull()
    expect(f3.contexts).toHaveLength(4)
    const longs = f3.orders.filter((o) => o.side === 'LONG').map((o) => o.symbol)
    const shorts = f3.orders.filter((o) => o.side === 'SHORT').map((o) => o.symbol)
    expect(Result.getOrThrow(fundObservedOpening(f3, new Set(longs))).funded).toEqual([])
    expect(
      Result.getOrThrow(fundObservedOpening(f3, new Set([...longs, shorts[0]]))).funded.map((f) => f.order.side),
    ).toEqual(['LONG', 'SHORT'])
    expect(opening({ trending: false, shortAllowed: false }).contexts).toEqual([])
    const pinned = opening({ minute: 2, trending: false, filledSymbol: longs[1], filledSide: 'LONG' })
    expect(pinned.contexts.map(({ order }) => order.symbol)).toEqual(shorts)
    expect(Result.isFailure(fundObservedOpening(pinned, new Set([longs[0], shorts[0]])))).toBe(true)
    expect(
      Result.getOrThrow(fundObservedOpening(pinned, new Set([shorts[0]]))).funded.map((f) => f.order.symbol),
    ).toEqual([shorts[0]])
    expect(Result.isFailure(planObservedOpening(makeV59Fixture({ minute: 29 }).owned.verified))).toBe(true)
  })
})

describe('bayn.jev.protocol.v59 consolidated Xenon + Jev System One cutover', () => {
  test('replays the completed trade range after latest-trade compaction and JSON storage', () => {
    const fixture = makeV59Fixture({ previousBucket: true })
    const live = Result.getOrThrow(
      makeOwnedJevObservation({ ...fixture.observation.payload, snapshot: fixture.snapshot }),
    )
    const expiresAt = new Date(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs).toISOString()
    const { plan } = Result.getOrThrow(prepareJevTradingSignalBatch(live, expiresAt, JevBatchPlanVersion.V8))
    const payload = JSON.parse(JSON.stringify(live.payload))
    const stored = JSON.parse(JSON.stringify(plan))
    expect(payload.trailing5sTradeBuckets).toBeDefined()
    expect(Result.getOrThrow(reproduceJevTradingSignalBatch(payload, stored)).batchId).toBe(plan.batchId)
    delete payload.trailing5sTradeBuckets
    expect(Result.isFailure(reproduceJevTradingSignalBatch(payload, stored))).toBe(true)
  })

  test('verifies execution tape independently of the earlier Jev signal after price compaction', async () => {
    const fixture = makeV59Fixture({ minute: 180, shortAllowed: false, previousBucket: true })
    const batch = await runV59BatchWithStubClient(fixture, (_symbol, request) =>
      Effect.succeed(makeV59Response(request)),
    )
    const target = Result.getOrThrow(
      decideJevEntry({
        observation: fixture.observation.payload,
        batchPlan: batch.plan,
        batchResult: batch.batchResult,
        decidedAt: batch.decidedAt,
      }),
    )
    const symbol = target.selectedSymbols[0]!
    expect(target.selectedSymbols).toHaveLength(1)
    const query = Result.getOrThrow(
      jevPricingQuery(
        fixture.draft,
        fixture.protocol,
        fixture.query.calendar,
        target.decidedAt,
        target.selectedSymbols,
      ),
    )
    const quote = fixture.snapshot.latestQuotes[symbol]!
    const trade = fixture.snapshot.trades.find((t) => t.symbol === symbol)!
    const print = (offset: number, relativeMs: number, price: number) => {
      const eventAt = new Date(Date.parse(query.rangeEndAt) + relativeMs).toISOString()
      return { ...trade, sourceOffset: String(offset), eventAt, ingestedAt: eventAt, price }
    }
    const cut = (low?: number) =>
      streamingFixtureFromRaw(
        {
          bars: [],
          quotes: [{ ...quote, bidPrice: 99.3, askPrice: 101.1 }],
          trades: [...(low === undefined ? [] : [print(1, -3000, low), print(2, -2000, 100.2)]), print(3, 100, 100.1)],
        },
        query,
      ).snapshot
    const valid = cut(100.1)
    const volatile = cut(98)
    expect(valid.trades).toHaveLength(1)
    expect(volatile.trades).toEqual(valid.trades)
    expect(volatile.manifest.contentHash).toBe(valid.manifest.contentHash)
    expect(compileJevEntry(target, fixture.snapshot, volatile)).toMatchObject({
      _tag: 'Failure',
      failure: { message: expect.stringContaining('RANGE') },
    })
    const document = await Effect.runPromise(matchedCommittedTargetFixture(fixture, target, '100000000000', valid))
    expect(document.orderedIntentIds).toHaveLength(1)
    const stored = JSON.parse(JSON.stringify(document))
    expect(Result.isSuccess(decodeExecutionDecisionDocument(stored))).toBe(true)
    expect(streamingPricingEvidenceIssues(stored)).toEqual([])
    const buckets = stored.executionMarketDataRows.trailing5sTradeBuckets
    expect(buckets).toEqual({
      [symbol]: {
        highPriceMicros: '100200000',
        lowPriceMicros: '100100000',
        closePriceMicros: '100200000',
        tradeCount: 2,
      },
    })
    const missing = await Effect.runPromise(matchedCommittedTargetFixture(fixture, target, '100000000000', cut()))
    expect(missing.executionMarketDataRows?.trailing5sTradeBuckets).toEqual({ [symbol]: null })
    expect(Result.isSuccess(decodeExecutionDecisionDocument(JSON.parse(JSON.stringify(missing))))).toBe(true)

    const rows = stored.executionMarketDataRows
    for (const invalid of [
      {},
      { ...buckets, EXTRA: null },
      { [symbol]: { ...buckets[symbol], closePriceMicros: '100300000' } },
      { [symbol]: { ...buckets[symbol], lowPriceMicros: '98000000' } },
    ]) {
      rows.trailing5sTradeBuckets = invalid
      expect(streamingPricingEvidenceIssues(stored)).toHaveLength(1)
    }
    delete rows.trailing5sTradeBuckets
    expect(Result.isFailure(decodeExecutionDecisionDocument(stored))).toBe(true)
    rows.trailing5sTradeBuckets = buckets
    const bars = stored.strategyDecision.evidence.observation.rows.bars
    const prior = bars.findLast((bar: { symbol: string }) => bar.symbol === symbol)
    prior.volume = 100
    expect(streamingPricingEvidenceIssues(stored)).toEqual([])
    prior.volume = 99
    expect(streamingPricingEvidenceIssues(stored)).toHaveLength(1)
  })

  test('preserves v58 hashes byte-for-byte and binds v59 identity to System One + BUNDLE_L1_L2T10_L3_G2', () => {
    expect(jevBehaviorHash).toBe('76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67')
    expect(v58EquityPolicyHash).toBe('206ec854bea5c3b8b35ed1d3a6c15832f8348b8d2a416ee5943754a26d994d8c')
    expect(candidateJevProtocolV58Identity.parameterHash).toBe(
      '74284354a2ffdd8275b35be229d029174e0c9734a1b24d07b787b3dc225e389c',
    )
    expect(candidateJevProtocolV58Identity.protocolHash).toBe(
      'f1ec5f74f0bb27bf231862177dd52d8977f8be0666668cbb739bb296cd929d40',
    )
    expect(Result.isSuccess(decodeJevProtocol(candidateJevProtocolV58Document))).toBe(true)

    expect(v59XenonJevPolicyHash).toBe('77966361055af0a1a3a24c7ae9d03dcb9d06cc3e491d2efde128e062e67cfda4')
    expect(v59EquityPolicyHash).toBe('4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89')
    expect(candidateJevProtocolV59Identity.parameterHash).toBe(
      'e43431d317651d08b12cca7eea5b574910208163f952bc5584f98cb70dfdae72',
    )
    expect(candidateJevProtocolV59Identity.protocolHash).toBe(
      'f6b0f64f33020871a350e2e053285d614e4d85f695616bf78362b6578673d452',
    )
    expect(Result.isSuccess(decodeJevProtocol(candidateJevProtocolV59Document))).toBe(true)
    expect(candidateJevProtocolV59Document.maximumEntryQuoteDriftBps).toBe(10)
    expect(candidateJevProtocolV59Document.maximumEntryLimitSlippageBps).toBe(10)
  })

  test('enforces sandbox-only broker environment guard and accepts V7 risk policy for v59', () => {
    const v59Runtime = makeJevStrategyRuntime(
      candidateJevProtocolV59Document,
      Result.getOrThrow(
        makeRuntimeProvenanceResult({
          ...provenance,
          strategy: {
            name: activeStrategyName,
            behaviorHash: jevBehaviorHash,
            parameterHash: candidateJevProtocolV59Identity.parameterHash,
            parameterSchemaVersion: candidateJevProtocolV59Document.schemaVersion,
          },
        }),
      ),
    )
    const liveAttempt = strategyExecutionRiskPolicy('acc-1', v59Runtime, BrokerEnvironment.Live)
    expect(Result.isFailure(liveAttempt)).toBe(true)
    const sandboxPolicy = Result.getOrThrow(strategyExecutionRiskPolicy('acc-1', v59Runtime, BrokerEnvironment.Sandbox))
    expect(sandboxPolicy.schemaVersion).toBe('bayn.execution-risk-policy.v7')
  })

  test.each([315, 330, 345])('rolling v59 respects phase close through grace and replay at m=%i', async (minute) => {
    const fixture = makeV59Fixture({ minute, previousBucket: true, shortAllowed: false })
    const batch = await runV59BatchWithStubClient(fixture, (_, request) => Effect.succeed(makeV59Response(request)))
    const observation = fixture.observation.payload
    const stored = JSON.parse(JSON.stringify(batch.plan)) as typeof batch.plan
    expect(Result.getOrThrow(reproduceJevTradingSignalBatch(observation, stored)).batchId).toBe(batch.plan.batchId)
    const target = Result.getOrThrow(
      decideJevEntry({
        observation,
        batchPlan: stored,
        batchResult: batch.batchResult,
        decidedAt: batch.decidedAt,
      }),
    )
    const compiled = Result.getOrThrow(compileJevEntry(target, fixture.snapshot, fixture.snapshot))
    for (const offset of [0, 1, 2]) {
      expect(originatingXenonDecisionMinute(minute + offset, 2, fixture.protocol)).toBe(minute === 315 ? minute : null)
    }
    if (minute === 315) {
      expect(target.selectedSymbols.length).toBeGreaterThan(0)
      expect(Object.values(compiled.maximumBuyQuantityAtoms).some((quantity) => BigInt(quantity) > 0n)).toBe(true)
    } else {
      expect(batch.plan.candidates.every((leg) => leg.status === JevCandidatePlanStatus.Excluded)).toBe(true)
      expect(target.selectedSymbols).toEqual([])
      expect(compiled.maximumBuyQuantityAtoms).toEqual({})
    }
  })

  test('prepares only Xenon candidate legs for Jev System One with zero jaggedness and causal VWAP at m=180', async () => {
    for (const minute of [1, 180]) {
      const fixture = makeV59Fixture({ minute })
      const expectedLegs = Result.getOrThrow(xenonEntryOrdersWithFeatures(fixture.owned.verified, { graceMinutes: 2 }))
      expect(expectedLegs.length).toBeGreaterThanOrEqual(1)
      expect(expectedLegs.length).toBeLessThanOrEqual(4)

      const expiresAt = new Date(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs).toISOString()
      const prepared = Result.getOrThrow(prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8))
      expect(prepared.plan.questionSetHash).toBe(v59XenonJevPolicyHash)

      const requested = prepared.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
      const excluded = prepared.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Excluded)
      expect(requested.map((c) => c.symbol).sort()).toEqual(expectedLegs.map((l) => l.order.symbol).sort())
      expect(excluded.length).toBe(fixture.protocol.candidateSymbols.length - requested.length)
      expect(excluded.every((c) => c.reason === JevEntryExclusion.DeterministicSignal)).toBe(true)

      const { buildV59XenonJevRequestFromEntryInput } = await import('./v59-xenon-candidate-request')
      for (const req of requested) {
        expect(Result.isSuccess(reproduceJevRequestFromObservation(req.request, fixture.observation.payload))).toBe(
          true,
        )
        const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request.request))
        expect(built.context.openingHistory?.length ?? 0).toBe(minute === 1 ? 30 : 0)
        expect(built.context.visibleSessionVwap).toHaveLength(minute === 1 ? 2 : 120)
        expect(lintV59XenonJevRequest(built.jevRequest)).toEqual([])
        expect(Object.keys(built.jevRequest.questions)).toHaveLength(12)
        expect(Object.keys(built.jevRequest.assets ?? {})).toHaveLength(1)
      }

      const reproducedPlan = Result.getOrThrow(
        reproduceJevTradingSignalBatch(structuredClone(fixture.observation.payload), structuredClone(prepared.plan)),
      )
      expect(reproducedPlan.batchId).toBe(prepared.plan.batchId)
    }
  })

  test.each([45, 46, 47, 180, 182, 300, 315, 317])(
    'funded Rolling Xenon at minute %i plans a buy within the funded quantity and replays exactly',
    async (minute) => {
      const fixture = makeV59Fixture({ minute, shortAllowed: false, previousBucket: true })
      const batch = await runV59BatchWithStubClient(fixture, (_symbol, req) =>
        Effect.succeed(
          makeV59Response(req, {
            catalyst: 0.24,
            excursion: 0.46,
            scoreProbs: { '0': 0.08, '1': 0.32, '2': 0.42, '3': 0.14, '4': 0.04 },
          }),
        ),
      )
      const evidence = JSON.parse(
        JSON.stringify({
          observation: fixture.observation.payload,
          batchPlan: batch.plan,
          batchResult: batch.batchResult,
          decidedAt: batch.decidedAt,
        }),
      )
      const target = Result.getOrThrow(decideJevEntry(evidence))
      expect(target.selectedSymbols).toHaveLength(1)
      const compiled = Result.getOrThrow(compileJevEntry(target, fixture.snapshot, fixture.snapshot))
      expect(BigInt(compiled.maximumBuyQuantityAtoms[target.selectedSymbols[0]!]!)).toBeGreaterThan(0n)
      const { protocol, draft, observedAt, portfolio } = fixture
      const broker = portfolio.brokerState
      const strategy = makeJevStrategyRuntime(protocol, provenance)
      const policy = Result.getOrThrow(
        strategyExecutionRiskPolicy(broker.account.accountId, strategy, BrokerEnvironment.Sandbox),
      )
      const { plannerInput } = Result.getOrThrow(
        prepareObservePlanner(
          {
            authorityGenerationHash: fixture.observation.payload.authorityGenerationHash,
            cycle: makeInitialCycle(draft, observedAt),
            executionModel: protocol.executionModel,
            policy,
            reconcile: Effect.die('unused'),
            strategy,
          },
          {
            evaluatedAt: observedAt,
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
                tradingDate: target.sessionDate,
                authority: null,
                authorityObservedAt: null,
                unknownMutationCount: 0,
                dailyTradedNotionalMicros: '0',
                dayStartEquityMicros: broker.account.equityMicros,
                peakEquityMicros: broker.account.equityMicros,
              },
            },
          },
          { ...compiled, signalDate: target.sessionDate },
          { allocationCapitalMicros: broker.account.equityMicros },
        ),
      )
      const plan = Result.getOrThrow(planTargets(plannerInput))
      const symbol = target.selectedSymbols[0]!
      expect(plan.status).toBe(TargetPlanStatus.Planned)
      expect(plan.intentTargets).toMatchObject([{ symbol, side: OrderSide.Buy }])
      const quantity = BigInt(plan.intentTargets[0]!.quantityAtoms)
      expect(quantity).toBeGreaterThan(0n)
      expect(quantity).toBeLessThanOrEqual(BigInt(compiled.maximumBuyQuantityAtoms[symbol]!))
      expect(Result.getOrThrow(planTargets(JSON.parse(JSON.stringify(plannerInput))))).toEqual(plan)

      const recorded = { ...plannerInput, entryRestriction: 'P2_SHADOW_ONLY' as const }
      expect(Result.isFailure(planTargets(recorded))).toBe(true)
      expect(recordedPlanMatches(recorded, target, plan)).toBe(false)
      const late = { ...plannerInput, submissionCutoffAt: plannerInput.observedAt }
      const { outputHash: _blockedHash, ...blocked } = Result.getOrThrow(planTargets(late))
      expect(blocked.reason).toBe(TargetPlanReason.SubmissionCutoffReached)
      const lateRecorded = { ...late, entryRestriction: 'P2_SHADOW_ONLY' as const }
      const lateMaterial = { ...blocked, inputHash: Result.getOrThrow(canonicalHashV1Result(lateRecorded)) }
      const lateReceipt = Result.getOrThrow(
        decodeTargetPlanResult({
          ...lateMaterial,
          outputHash: Result.getOrThrow(canonicalHashV1Result(lateMaterial)),
        }),
      )
      expect(recordedPlanMatches(lateRecorded, target, lateReceipt)).toBe(true)
      expect(recordedPlanMatches(recorded, target, lateReceipt)).toBe(false)

      const { outputHash: _, ...original } = plan
      const receipt = {
        ...original,
        inputHash: Result.getOrThrow(canonicalHashV1Result(recorded)),
        status: TargetPlanStatus.NoTrade,
        reason: TargetPlanReason.TargetsSatisfied,
        targets: plan.targets.map((item) => ({ ...item, targetQuantityAtoms: '0' })),
        requiredReferenceBuyNotionalMicros: '0',
        residualBuyingPowerMicros: plan.availableBuyingPowerMicros,
        intentTargets: [],
      }
      const archived = Result.getOrThrow(
        decodeTargetPlanResult({
          ...receipt,
          outputHash: Result.getOrThrow(canonicalHashV1Result(receipt)),
        }),
      )
      expect(recordedPlanMatches(recorded, target, archived)).toBe(true)
      expect(recordedPlanMatches(plannerInput, target, archived)).toBe(false)
      expect(
        recordedPlanMatches({ ...recorded, maximumInputAgeMs: recorded.maximumInputAgeMs + 1 }, target, archived),
      ).toBe(false)
    },
    15000,
  )

  test('admits strong v59 candidates with BUNDLE_L1_L2T10_L3_G2 and enforces 25bp grace anti-chase', async () => {
    // F1 opening basket with shortable hedge (AAPL) and liquid 1m bar admitted and compiled under ShortLiquidityGatePolicyV2
    const f1Fixture = makeV59Fixture({ minute: 1, shortAllowed: true, barVolume: 5_000 })
    const f1Run = await runV59BatchWithStubClient(f1Fixture, (_sym, req) => Effect.succeed(makeV59Response(req)))
    const f1Target = Result.getOrThrow(
      decideJevEntry({
        observation: f1Fixture.observation.payload,
        batchPlan: f1Run.plan,
        batchResult: f1Run.batchResult,
        decidedAt: f1Run.decidedAt,
      }),
    )
    expect(f1Target.selectedSymbols).toEqual(['AAPL'])
    expect(f1Target.exitPolicy.plans['AAPL']!.levels.source.setup).toBe('XENON_V2D')
    const f1Compiled = Result.getOrThrow(compileJevEntry(f1Target, f1Fixture.snapshot, f1Fixture.snapshot))
    expect(BigInt(f1Compiled.maximumSellQuantityAtoms['AAPL']!)).toBeGreaterThan(0n)

    // Rolling Xenon long admitted and compiled cleanly
    const p2Fixture = makeV59Fixture({ minute: 180, shortAllowed: false })
    const p2Run = await runV59BatchWithStubClient(p2Fixture, (_sym, req) => Effect.succeed(makeV59Response(req)))
    const p2Target = Result.getOrThrow(
      decideJevEntry({
        observation: p2Fixture.observation.payload,
        batchPlan: p2Run.plan,
        batchResult: p2Run.batchResult,
        decidedAt: p2Run.decidedAt,
      }),
    )
    expect(p2Target.selectedSymbols).toHaveLength(1)
    const symbol = p2Target.selectedSymbols[0]!
    expect(p2Target.exitPolicy.plans[symbol]!.levels.source.setup).toBe('XENON_V2D')
    const p2Compiled = Result.getOrThrow(compileJevEntry(p2Target, p2Fixture.snapshot, p2Fixture.snapshot))
    expect(BigInt(p2Compiled.maximumBuyQuantityAtoms[symbol]!)).toBeGreaterThan(0n)

    // Verify 25bp grace anti-chase guard directly
    expect(
      evaluateXenonGraceAntiChaseGuard({
        side: 'LONG',
        minute: 2,
        originatingMinute: 1,
        originatingBarCloseMicros: 100_000_000n,
        referencePriceMicros: 100_200_000n, // +20bp <= 25bp
        maxDriftBps: XENON_V59_GRACE_ANTI_CHASE_MAX_DRIFT_BPS,
      }).admitted,
    ).toBe(true)
    expect(
      evaluateXenonGraceAntiChaseGuard({
        side: 'LONG',
        minute: 2,
        originatingMinute: 1,
        originatingBarCloseMicros: 100_000_000n,
        referencePriceMicros: 100_300_000n, // +30bp > 25bp
        maxDriftBps: XENON_V59_GRACE_ANTI_CHASE_MAX_DRIFT_BPS,
      }),
    ).toMatchObject({ admitted: false, rejectionReason: 'GRACE_ANTI_CHASE_DRIFT_EXCEEDS_CAP' })
  })

  test('vetoes red-flag, unreadable, and bimodal candidates and fails closed on API error', async () => {
    const fixture = makeV59Fixture({ minute: 1, shortAllowed: true, barVolume: 5_000 })
    for (const badOverrides of [
      { brokenTape: 0.78 },
      { chartIdentifiable: 0.2 },
      { scoreProbs: { '0': 0.2, '1': 0.15, '2': 0, '3': 0.05, '4': 0.6 } },
    ]) {
      const { plan, batchResult, decidedAt } = await runV59BatchWithStubClient(fixture, (_sym, req) =>
        Effect.succeed(makeV59Response(req, badOverrides)),
      )
      const target = Result.getOrThrow(
        decideJevEntry({ observation: fixture.observation.payload, batchPlan: plan, batchResult, decidedAt }),
      )
      expect(target.selectedSymbols).toEqual([])
      expect(Object.values(target.entryPlanRejections)).toContain('UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS')
    }

    // Fail-closed on Jev API error / timeout: usableEntryBatchInferences rejects batch
    const failed = await runV59BatchWithStubClient(fixture, () =>
      Effect.fail({ failure: JevFailure.Timeout, requestHash: '0'.repeat(64) }),
    )
    expect(
      Result.isFailure(
        usableEntryBatchInferences(
          failed.plan,
          failed.batchResult,
          Date.parse(failed.decidedAt),
          JevBatchPlanVersion.V8,
        ),
      ),
    ).toBe(true)

    // Missing inference in selectJevEntryCandidates also fails closed (never bypasses Jev!)
    const requestedCandidates = failed.plan.candidates.map((c) => ({
      symbol: c.symbol,
      status: c.status,
      ...(c.status === JevCandidatePlanStatus.Excluded ? { reason: c.reason } : {}),
    }))
    const noInf = Result.getOrThrow(selectJevEntryCandidates(fixture.owned.verified, [], requestedCandidates))
    expect(noInf.selected).toEqual([])
    expect(Object.values(noInf.entryPlanRejections)).toContain('UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS')
  })

  test('STRICT_HEDGE_PRESERVING drops unhedged F1 basket when hedge is vetoed and preserves remaining leg during 2m grace', async () => {
    // 1. Hedge (AAPL) vetoed -> all directional legs dropped
    const f1 = makeV59Fixture({ minute: 1, shortAllowed: true })
    const vetoHedge = await runV59BatchWithStubClient(f1, (sym, req) =>
      Effect.succeed(makeV59Response(req, sym === 'AAPL' ? { exhaustionChase: 0.85 } : undefined)),
    )
    const dropped = Result.getOrThrow(
      decideJevEntry({
        observation: f1.observation.payload,
        batchPlan: vetoHedge.plan,
        batchResult: vetoHedge.batchResult,
        decidedAt: vetoHedge.decidedAt,
      }),
    )
    expect(dropped.selectedSymbols).toEqual([])

    // 2. When shortAllowed=false -> ZERO orphan Jev requests are emitted before inference!
    const unshortableFixture = makeV59Fixture({ minute: 1, shortAllowed: false, barVolume: 5_000 })
    const unshortableRun = await runV59BatchWithStubClient(unshortableFixture, (_sym, req) =>
      Effect.succeed(makeV59Response(req)),
    )
    expect(unshortableRun.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)).toEqual([])
    const unshortableDecision = Result.getOrThrow(
      decideJevEntry({
        observation: unshortableFixture.observation.payload,
        batchPlan: unshortableRun.plan,
        batchResult: unshortableRun.batchResult,
        decidedAt: unshortableRun.decidedAt,
      }),
    )
    expect(unshortableDecision.selectedSymbols).toEqual([])

    // 3. Hedge (AAPL) passes Jev but fails ShortLiquidityGatePolicyV2 (prior-1m volume=1000 -> 250sh cap < ~300sh)
    const blockedFixture = makeV59Fixture({ minute: 1, shortAllowed: true, barVolume: 1_000 })
    const blockedRun = await runV59BatchWithStubClient(blockedFixture, (_sym, req) =>
      Effect.succeed(makeV59Response(req)),
    )
    const hedgeFundingBlocked = Result.getOrThrow(
      decideJevEntry({
        observation: blockedFixture.observation.payload,
        batchPlan: blockedRun.plan,
        batchResult: blockedRun.batchResult,
        decidedAt: blockedRun.decidedAt,
      }),
    )
    expect(hedgeFundingBlocked.selectedSymbols).toEqual([])
    expect(hedgeFundingBlocked.entryPlanRejections['AAPL']).toBe('NO_FUNDED_CANDIDATES')

    // 3. Grace continuation m=2 with hedge AAPL already filled -> remaining directional leg is NOT falsely dropped
    const grace = makeV59Fixture({ minute: 2, shortAllowed: true, filledSymbol: 'AAPL', filledSide: 'SHORT' })
    const graceRun = await runV59BatchWithStubClient(grace, (_sym, req) => Effect.succeed(makeV59Response(req)))
    expect(graceRun.plan.candidates.find((c) => c.symbol === 'AAPL')).toMatchObject({
      status: JevCandidatePlanStatus.Excluded,
      reason: JevEntryExclusion.ConcurrentPositionOccupied,
    })
    const continued = Result.getOrThrow(
      decideJevEntry({
        observation: grace.observation.payload,
        batchPlan: graceRun.plan,
        batchResult: graceRun.batchResult,
        decidedAt: graceRun.decidedAt,
      }),
    )
    expect(continued.selectedSymbols).toHaveLength(1)
    expect(continued.selectedSymbols[0]).not.toBe('AAPL')
  })

  const decideOpening = async (fixture: ReturnType<typeof makeV59Fixture>, vetoSymbol?: string) => {
    const run = await runV59BatchWithStubClient(fixture, (symbol, request) =>
      Effect.succeed(makeV59Response(request, symbol === vetoSymbol ? { exhaustionChase: 0.85 } : undefined)),
    )
    return Result.getOrThrow(
      decideJevEntry({
        observation: fixture.observation.payload,
        batchPlan: run.plan,
        batchResult: run.batchResult,
        decidedAt: run.decidedAt,
      }),
    )
  }

  test('retained veto receipts replay their original long-first F3 sequence', async () => {
    const options = { trending: false, barVolume: 5_000, protocolDocument: retainedVetoV59Document }
    const base = makeV59Fixture(options)
    const legs = Result.getOrThrow(xenonEntryOrdersWithFeatures(base.owned.verified, { graceMinutes: 2 }))
    const longs = legs.filter(({ order }) => order.side === 'LONG').map(({ order }) => order.symbol)
    const grace = makeV59Fixture({ ...options, minute: 3, filledSymbol: longs[0], filledSide: 'LONG' })
    const decision = await decideOpening(grace)
    expect(decision.selectedSymbols).toEqual([longs[1]])
  })

  test.each(['F1', 'F3'])('the last opening tick cannot start a fresh %s pair', async (basket) => {
    const fixture = makeV59Fixture({ minute: 3, trending: basket === 'F1', barVolume: 5_000 })
    const run = await runV59BatchWithStubClient(fixture, () => Effect.die('no time to fill a second leg'))
    expect(run.plan.candidates.every((candidate) => candidate.status === JevCandidatePlanStatus.Excluded)).toBe(true)
  })

  test('a balanced F3 pair cannot start another on the last opening tick', () => {
    const fixture = makeV59Fixture({ minute: 3, trending: false })
    const base = makeV59Fixture({ trending: false })
    const legs = Result.getOrThrow(xenonEntryOrdersWithFeatures(base.owned.verified, { graceMinutes: 2 }))
    const positions = (['LONG', 'SHORT'] as const).map((side) => ({
      symbol: legs.find(({ order }) => order.side === side)!.order.symbol,
      quantityAtoms: side === 'LONG' ? '1000000000' : '-1000000000',
      marketPriceMicros: '100000000',
    }))
    const candidates = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(
        {
          ...fixture.owned.verified,
          portfolio: { brokerState: { ...fixture.portfolio.brokerState, positions } },
          xenonFilledSymbols: positions.map(({ symbol }) => symbol),
        },
        { graceMinutes: 2 },
      ),
    )
    expect(candidates).toEqual([])
  })

  test.each(['LONG', 'SHORT'] as const)(
    'F3_W1A completes the pair after a filled %s before adding exposure',
    async (filledSide) => {
      const options = { trending: false, barVolume: 5_000 }
      const base = makeV59Fixture(options)
      const legs = Result.getOrThrow(xenonEntryOrdersWithFeatures(base.owned.verified, { graceMinutes: 2 }))
      const filledSymbol = legs.find(({ order }) => order.side === filledSide)!.order.symbol
      const grace = makeV59Fixture({ ...options, minute: 3, filledSymbol, filledSide })
      const remaining = Result.getOrThrow(xenonEntryOrdersWithFeatures(grace.owned.verified, { graceMinutes: 2 }))
      expect(remaining.map(({ order }) => order.side)).toEqual(
        filledSide === 'LONG' ? ['SHORT', 'SHORT'] : ['LONG', 'LONG'],
      )
      const decision = await decideOpening(grace)
      expect(decision.selectedSymbols).toHaveLength(1)
      const next = legs.find(({ order }) => order.symbol === decision.selectedSymbols[0])
      expect(next?.order.side).toBe(filledSide === 'LONG' ? 'SHORT' : 'LONG')
      for (const { order } of legs.filter(({ order }) => order.side === filledSide)) {
        expect(decision.entryPlanRejections[order.symbol]).toBeUndefined()
      }
    },
  )

  test.each(['funded', 'blocked', 'retained'])(
    'F3_W1A rejection reasons for a replacement long (%s)',
    async (scenario) => {
      const bothBlocked = scenario === 'blocked'
      const base = makeV59Fixture({
        trending: false,
        barVolume: 5_000,
        protocolDocument: scenario === 'retained' ? retainedVetoV59Document : candidateJevProtocolV59Document,
      })
      const legs = Result.getOrThrow(xenonEntryOrdersWithFeatures(base.owned.verified, { graceMinutes: 2 }))
      const longs = legs.filter((l) => l.order.side === 'LONG').map((l) => l.order.symbol)
      const shorts = legs.filter((l) => l.order.side === 'SHORT').map((l) => l.order.symbol)
      expect(longs).toHaveLength(2)
      expect(shorts).toHaveLength(2)
      const [l1, l2] = longs.sort() as [string, string]
      const [, s2] = shorts as [string, string]

      // One short passes Jev. When the first long fails funding its runner-up can take its place.
      const accountId = base.portfolio.brokerState.account.accountId
      const portfolioWithLongCooldowns = Result.getOrThrow(
        decodeJevPortfolio({
          purpose: JevPurpose.Entry,
          concurrentDisjointPositions: true,
          brokerState: base.portfolio.brokerState,
          sessionStoppedSides: (bothBlocked ? [l1, l2] : [l1]).map((symbol) => ({
            symbol,
            side: 'LONG' as const,
            stoppedAt: base.observedAt,
          })),
        }),
      )
      const f3Obs = Result.getOrThrow(
        makeJevObservation({
          cycleId: base.draft.identity.cycleId,
          authorityGenerationHash: 'b'.repeat(64),
          portfolio: portfolioWithLongCooldowns,
          protocol: base.protocol,
          snapshot: base.snapshot,
          xenonHistory: base.observation.payload.xenonHistory!,
          equityShortEligibility: base.observation.payload.equityShortEligibility!,
        }),
      )
      expect(accountId.length).toBeGreaterThan(0)
      const f3Owned = Result.getOrThrow(ownJevObservation(f3Obs.payload))
      const f3Fixture = { ...base, observation: f3Obs, owned: f3Owned, portfolio: portfolioWithLongCooldowns }
      const decided = await decideOpening(f3Fixture, s2)
      expect(decided.selectedSymbols).toEqual(bothBlocked ? [] : [l2])
      expect(decided.entryPlanRejections[l1]).toBe('NO_FUNDED_CANDIDATES')
      if (bothBlocked) expect(decided.entryPlanRejections[l2]).toBe('NO_FUNDED_CANDIDATES')
      else if (scenario === 'retained')
        expect(decided.entryPlanRejections[l2]).toBe('UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS')
      else expect(decided.entryPlanRejections[l2]).toBeUndefined()
    },
  )

  test('loadNativeEntryObservation reloads final v59 snapshot after loadEligibility completes', async () => {
    const f = makeV59Fixture({ minute: 2, shortAllowed: true, barVolume: 5_000 })
    const startMs = Date.parse(f.observedAt)
    const afterEligibilityAt = new Date(startMs + 500).toISOString()
    const { protocol, query } = nativeJevMarketInputs(
      JevPurpose.Entry,
      afterEligibilityAt,
      candidateJevProtocolV59Document,
    )
    const perSymbol = <T>(get: (symbol: string) => T) =>
      Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
    const rawAfter = makeIntradayMomentumTestSnapshot(
      protocol,
      query,
      perSymbol(() => 0.002),
      100,
      perSymbol(() => 1_000),
    )
    const openMs = Date.parse(
      regularEquitySessions(
        f.snapshot.manifest.calendar as Exclude<typeof f.snapshot.manifest.calendar, { readonly kind: 'continuous' }>,
      ).find((entry) => entry.date === f.snapshot.manifest.sessionDate)!.openAt,
    )
    const afterSnapshot = streamingFixtureFromRaw(
      {
        ...rawAfter,
        bars: rawAfter.bars.map((bar) => ({
          ...bar,
          close: Date.parse(bar.eventAt) === openMs + 150 * 60_000 ? 100 : 100.2,
          volume: 5_000,
        })),
      },
      query,
    ).snapshot
    const events: string[] = []
    const loaded = await Effect.runPromise(
      loadNativeEntryObservation(
        {
          cycleId: f.draft.identity.cycleId,
          authorityGenerationHash: 'b'.repeat(64),
          protocol: f.protocol,
          portfolio: f.portfolio,
          xenonHistory: f.observation.payload.xenonHistory!,
        },
        f.snapshot.manifest.rangeEndAt,
        Effect.sync(() => {
          const isPost = events.includes('eligibility')
          events.push(isPost ? `snapshot:${afterEligibilityAt}` : `snapshot:${f.observedAt}`)
          return isPost ? afterSnapshot : f.snapshot
        }),
        Effect.sync(() => {
          events.push('eligibility')
          return Object.fromEntries(
            Object.entries(f.observation.payload.equityShortEligibility!).map(([sym, entry]) => [
              sym,
              {
                ...entry,
                accountObservedAt: afterEligibilityAt,
                configurationObservedAt: afterEligibilityAt,
                assetObservedAt: afterEligibilityAt,
              },
            ]),
          )
        }),
      ).pipe(
        Effect.provideService(CandidateObservationStore, {
          record: () => Effect.die('unexpected write'),
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
          readXenonWindow: () => Effect.succeed(null),
        }),
      ),
    )
    expect(events.at(-2)).toBe('eligibility')
    expect(events.at(-1)).toBe(`snapshot:${afterEligibilityAt}`)
    expect(loaded.observation.payload.observedAt).toBe(afterEligibilityAt)
    const aaplElig = loaded.observation.payload.equityShortEligibility?.['AAPL']
    expect(
      equityShortIsEligible(
        aaplElig,
        f.portfolio.brokerState.account.accountId,
        'AAPL',
        loaded.observation.payload.observedAt,
      ),
    ).toBe(true)
  })

  test('F1 prioritizes the missing F1_MEGA_HEDGE once a directional leg is filled', () => {
    const base = makeV59Fixture({ trending: true, shortAllowed: true, barVolume: 5_000 })
    const legs = Result.getOrThrow(xenonEntryOrdersWithFeatures(base.owned.verified, { graceMinutes: 2 }))
    const dir = legs.find(({ order }) => order.tag !== 'F1_MEGA_HEDGE')
    const hedge = legs.find(({ order }) => order.tag === 'F1_MEGA_HEDGE')
    expect(dir).toBeDefined()
    expect(hedge).toBeDefined()
    const grace = makeV59Fixture({
      minute: 2,
      trending: true,
      shortAllowed: true,
      barVolume: 5_000,
      filledSymbol: dir!.order.symbol,
      filledSide: dir!.order.side,
    })
    const remaining = Result.getOrThrow(xenonEntryOrdersWithFeatures(grace.owned.verified, { graceMinutes: 2 }))
    expect(remaining.map(({ order }) => order.tag)).toEqual(['F1_MEGA_HEDGE'])
    expect(remaining.map(({ order }) => order.symbol)).toEqual([hedge!.order.symbol])
  })

  test('validateXenonFills rejects wrong-side and partially-filled stop orders', async () => {
    const f = makeV59Fixture({ minute: 2, shortAllowed: true, filledSymbol: 'AAPL', filledSide: 'SHORT' })
    const protectionIntentId = 'c'.repeat(64)
    const aaplPos = f.portfolio.brokerState.positions.find((p) => p.symbol === 'AAPL')!
    const absQty =
      BigInt(aaplPos.quantityAtoms) < 0n ? (-BigInt(aaplPos.quantityAtoms)).toString() : aaplPos.quantityAtoms
    const baseStop = {
      ...f.portfolio.brokerState.orders[0]!,
      brokerOrderId: 'broker-stop-check',
      clientOrderId: 'client-stop-check',
      intentId: protectionIntentId,
      symbol: 'AAPL',
      side: OrderSide.Buy,
      orderType: OrderType.StopLimit,
      status: OrderStatus.New,
      quantityAtoms: absQty,
      filledQuantityAtoms: '0',
    }
    const decodeWithStop = (overrides: Partial<typeof baseStop>) => {
      const baseState = { ...f.portfolio.brokerState, orders: [{ ...baseStop, ...overrides }] }
      const hash = Result.getOrThrow(reconciledStateHash(baseState))
      return decodeJevPortfolio({
        ...f.portfolio,
        brokerState: {
          ...baseState,
          reconciliation: { ...baseState.reconciliation, expectedHash: hash, observedHash: hash },
        },
      })
    }
    const runWithStop = (overrides: Partial<typeof baseStop>) => {
      const portfolio = Result.getOrThrow(decodeWithStop(overrides))
      return Effect.runPromise(
        loadNativeEntryObservation(
          {
            cycleId: f.draft.identity.cycleId,
            authorityGenerationHash: 'b'.repeat(64),
            protocol: f.protocol,
            portfolio,
            xenonHistory: f.observation.payload.xenonHistory!,
          },
          f.snapshot.manifest.rangeEndAt,
          Effect.succeed(f.snapshot),
          Effect.succeed(f.observation.payload.equityShortEligibility!),
        ).pipe(
          Effect.provideService(CandidateObservationStore, {
            record: () => Effect.die('unexpected write'),
            latestJevWindowEnd: () => Effect.succeed(Option.some(f.snapshot.manifest.rangeEndAt)),
            readXenonWindow: () =>
              Effect.succeed([
                {
                  cycleId: 'other-cycle-id',
                  authorityGenerationHash: 'b'.repeat(64),
                  symbol: 'AAPL',
                  protectionIntentIds: [protectionIntentId],
                },
              ]),
          }),
          Effect.result,
        ),
      )
    }
    expect(Result.isSuccess(await runWithStop({}))).toBe(true)
    expect(Result.isFailure(decodeWithStop({ side: OrderSide.Sell }))).toBe(true)
    const partialFill = await runWithStop({ status: OrderStatus.PartiallyFilled, filledQuantityAtoms: '1000000000' })
    expect(partialFill).toMatchObject({ _tag: 'Failure', failure: { _tag: 'JevAwaitingFreshWindow' } })
  })

  test('validateXenonFills accepts Alpaca Held/Accepted stops normalized to OrderStatus.Pending', async () => {
    const f = makeV59Fixture({ minute: 2, shortAllowed: true, filledSymbol: 'AAPL', filledSide: 'SHORT' })
    const protectionIntentId = 'c'.repeat(64)
    const aaplPos = f.portfolio.brokerState.positions.find((p) => p.symbol === 'AAPL')!
    const absQty =
      BigInt(aaplPos.quantityAtoms) < 0n ? (-BigInt(aaplPos.quantityAtoms)).toString() : aaplPos.quantityAtoms
    const pendingStopOrder = {
      ...f.portfolio.brokerState.orders[0]!,
      brokerOrderId: 'broker-stop-pending-1',
      clientOrderId: 'client-stop-pending-1',
      intentId: protectionIntentId,
      symbol: 'AAPL',
      orderType: OrderType.StopLimit,
      status: OrderStatus.Pending,
      quantityAtoms: absQty,
    }
    const baseState = {
      ...f.portfolio.brokerState,
      orders: [pendingStopOrder],
    }
    const hash = Result.getOrThrow(reconciledStateHash(baseState))
    const portfolio = Result.getOrThrow(
      decodeJevPortfolio({
        ...f.portfolio,
        brokerState: {
          ...baseState,
          reconciliation: {
            ...baseState.reconciliation,
            expectedHash: hash,
            observedHash: hash,
          },
        },
      }),
    )
    const loaded = await Effect.runPromise(
      loadNativeEntryObservation(
        {
          cycleId: f.draft.identity.cycleId,
          authorityGenerationHash: 'b'.repeat(64),
          protocol: f.protocol,
          portfolio,
          xenonHistory: f.observation.payload.xenonHistory!,
        },
        f.snapshot.manifest.rangeEndAt,
        Effect.succeed(f.snapshot),
        Effect.succeed(f.observation.payload.equityShortEligibility!),
      ).pipe(
        Effect.provideService(CandidateObservationStore, {
          record: () => Effect.die('unexpected write'),
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
          readXenonWindow: () =>
            Effect.succeed([
              {
                cycleId: 'other-cycle-id',
                authorityGenerationHash: 'b'.repeat(64),
                symbol: 'AAPL',
                protectionIntentIds: [protectionIntentId],
              },
            ]),
        }),
      ),
    )
    expect(loaded.observation.payload.xenonFilledSymbols).toEqual(['AAPL'])
  })

  test('Rolling Xenon entry minutes respect 210-minute NYSE early-close half-days', () => {
    expect(isRollingXenonMinute(165, 210)).toBe(true)
    expect(isRollingXenonMinute(180, 210)).toBe(false)
    expect(isRollingXenonMinute(315, 210)).toBe(false)
    expect(isRollingXenonMinute(315, 390)).toBe(true)
    expect(originatingXenonDecisionMinute(165, 2, candidateJevProtocolV59Document, 210)).toBe(165)
    expect(originatingXenonDecisionMinute(167, 2, candidateJevProtocolV59Document, 210)).toBe(165)
    expect(originatingXenonDecisionMinute(180, 2, candidateJevProtocolV59Document, 210)).toBeNull()
    expect(originatingXenonDecisionMinute(182, 2, candidateJevProtocolV59Document, 210)).toBeNull()
    expect(originatingXenonDecisionMinute(195, 2, candidateJevProtocolV59Document, 210)).toBeNull()
    expect(originatingXenonDecisionMinute(180, 2, candidateJevProtocolV59Document, 390)).toBe(180)
  })

  test('SINGLE_LEG_PER_WINDOW promotes next Jev-admitted P2_MID leg on veto/unfunded and blocks stacking after fill', async () => {
    const flat = makeV59Fixture({ minute: 45, previousBucket: true })
    const flatBatch = await runV59BatchWithStubClient(flat, (_, request) => Effect.succeed(makeV59Response(request)))
    const evidence = {
      observation: flat.observation.payload,
      batchPlan: JSON.parse(JSON.stringify(flatBatch.plan)) as typeof flatBatch.plan,
      batchResult: flatBatch.batchResult,
      decidedAt: flatBatch.decidedAt,
    }
    const control = Result.getOrThrow(decideJevEntry(evidence))
    const shadow = Result.getOrThrow(
      decideJevEntryWithPostInferencePolicy(evidence, { v59P2ConcentrationPolicy: 'SINGLE_LEG_PER_WINDOW' }),
    )
    expect(control.selectedSymbols).toHaveLength(1)
    const firstSym = control.selectedSymbols[0]!
    expect(shadow.schemaVersion).toBe('bayn.jev-entry-shadow-decision.v1')
    expect(shadow.p2ConcentrationPolicy).toBe('SINGLE_LEG_PER_WINDOW')
    expect(shadow.postInferencePolicyHash).toBe(v59P2SingleLegSelectionPolicyHash)
    expect(shadow.selectedSymbols).toEqual([firstSym])
    expect(isOwnedJevEntryTarget(control)).toBe(true)
    expect(isOwnedJevEntryTarget(shadow)).toBe(false)

    // Vetoing the first P2_MID leg promotes the next Jev-admitted leg (consequential Jev decision)
    const vetoBatch = await runV59BatchWithStubClient(flat, (symbol, request) =>
      Effect.succeed(makeV59Response(request, symbol === firstSym ? { chartIdentifiable: 0.05 } : undefined)),
    )
    const vetoShadow = Result.getOrThrow(
      decideJevEntryWithPostInferencePolicy(
        {
          observation: flat.observation.payload,
          batchPlan: JSON.parse(JSON.stringify(vetoBatch.plan)) as typeof vetoBatch.plan,
          batchResult: vetoBatch.batchResult,
          decidedAt: vetoBatch.decidedAt,
        },
        { v59P2ConcentrationPolicy: 'SINGLE_LEG_PER_WINDOW' },
      ),
    )
    expect(vetoShadow.selectedSymbols).toHaveLength(1)
    expect(vetoShadow.selectedSymbols[0]).not.toBe(firstSym)
    expect(vetoShadow.entryPlanRejections[firstSym]).toBe('UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS')

    // When the first P2_MID leg fails quote/funding, fixed-point loop promotes the next Jev-admitted funded leg
    const unfunded = makeV59Fixture({ minute: 45, previousBucket: true, missingQuote: firstSym })
    const unfundedBatch = await runV59BatchWithStubClient(unfunded, (_, request) =>
      Effect.succeed(makeV59Response(request)),
    )
    const unfundedShadow = Result.getOrThrow(
      decideJevEntryWithPostInferencePolicy(
        {
          observation: unfunded.observation.payload,
          batchPlan: JSON.parse(JSON.stringify(unfundedBatch.plan)) as typeof unfundedBatch.plan,
          batchResult: unfundedBatch.batchResult,
          decidedAt: unfundedBatch.decidedAt,
        },
        { v59P2ConcentrationPolicy: 'SINGLE_LEG_PER_WINDOW' },
      ),
    )
    expect(unfundedShadow.selectedSymbols).toHaveLength(1)
    expect(unfundedShadow.selectedSymbols[0]).not.toBe(firstSym)

    // Once the first P2_MID leg is filled (minute 46 grace tick), active v59 stacks the next leg while
    // SINGLE_LEG_PER_WINDOW blocks stacking without altering active v59 identity.
    const stacked = makeV59Fixture({
      minute: 46,
      previousBucket: true,
      filledSymbol: firstSym,
      filledSide: 'LONG',
    })
    const stackedBatch = await runV59BatchWithStubClient(stacked, (_, request) =>
      Effect.succeed(makeV59Response(request)),
    )
    const stackedEvidence = {
      observation: stacked.observation.payload,
      batchPlan: JSON.parse(JSON.stringify(stackedBatch.plan)) as typeof stackedBatch.plan,
      batchResult: stackedBatch.batchResult,
      decidedAt: stackedBatch.decidedAt,
    }
    const stackedControl = Result.getOrThrow(decideJevEntry(stackedEvidence))
    const stackedShadow = Result.getOrThrow(
      decideJevEntryWithPostInferencePolicy(stackedEvidence, { v59P2ConcentrationPolicy: 'SINGLE_LEG_PER_WINDOW' }),
    )
    expect(stackedControl.selectedSymbols).toHaveLength(1)
    expect(stackedControl.selectedSymbols[0]).not.toBe(firstSym)
    expect(stackedShadow.selectedSymbols).toEqual([])
    expect(stackedShadow.entryPlanRejections[stackedControl.selectedSymbols[0]!]).toBe(
      'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS',
    )
    expect(isOwnedJevEntryTarget(stackedShadow)).toBe(false)
  })

  test('v59 restores pre-17666 default admission while opt-in shadow candidate isolates drift and P2_MID reversals', async () => {
    const p2Fixture = makeV59Fixture({ minute: 180, shortAllowed: false, previousBucket: true })
    const p2Batch = await runV59BatchWithStubClient(p2Fixture, (_symbol, req) => Effect.succeed(makeV59Response(req)))
    const p2Target = Result.getOrThrow(
      decideJevEntry({
        observation: p2Fixture.observation.payload,
        batchPlan: p2Batch.plan,
        batchResult: p2Batch.batchResult,
        decidedAt: p2Batch.decidedAt,
      }),
    )
    const p2Sym = p2Target.selectedSymbols[0]!
    expect(p2Target.exitPolicy.plans[p2Sym]?.levels.source).toMatchObject({ setup: 'XENON_V2D' })
    const p2BaseQuote = p2Fixture.snapshot.latestQuotes[p2Sym]!

    // 1. P2_MID post-observation tight-quote reversal (-11.2bp on ~8.5bp spread): control admits, shadow rejects.
    const p2ObsSnapshot = {
      ...p2Fixture.snapshot,
      latestQuotes: {
        ...p2Fixture.snapshot.latestQuotes,
        [p2Sym]: { ...p2BaseQuote, bidPrice: 100.19, askPrice: 100.21 }, // mid 100.20 (2bp spread)
      },
    }
    const p2ReversedPricing = {
      ...p2Fixture.snapshot,
      latestQuotes: {
        ...p2Fixture.snapshot.latestQuotes,
        [p2Sym]: { ...p2BaseQuote, bidPrice: 100.045, askPrice: 100.13 }, // mid 100.0875 (~8.5bp spread, -11.2bp rev)
      },
      trades: p2Fixture.snapshot.trades.map((trade) =>
        trade.symbol === p2Sym ? { ...trade, price: 100.0875 } : trade,
      ),
    }
    expect(Result.isSuccess(compileJevEntry(p2Target, p2ObsSnapshot, p2ReversedPricing))).toBe(true)
    const revCompared = Result.getOrThrow(
      compareJevEntryWithEvidenceShadow(
        p2Target,
        p2ObsSnapshot,
        p2ReversedPricing,
        v59EvidenceDriftP2ReversalShadowCandidate,
      ),
    )
    expect(Result.isSuccess(revCompared.control)).toBe(true)
    expect(revCompared.comparison).toMatchObject({
      mode: 'shadow',
      grantsLiveCapitalAuthority: false,
      candidateId: v59EvidenceDriftP2ReversalShadowCandidate.candidateId,
      candidatePolicyHash: v59EvidenceDriftP2ReversalShadowCandidate.policyHash,
      controlProtocolSchemaVersion: 'bayn.jev.protocol.v59',
      controlOutcome: 'ADMITTED',
      shadowOutcome: 'REJECTED',
      diverged: true,
      controlRejectionReason: null,
      shadowRejectionKind: 'POST_OBSERVATION_REVERSAL',
      shadowRejectionReason: 'Jev post-observation thesis reversal',
      shadowRejectedSymbol: p2Sym,
    })

    // 2. P2_MID delayed-observation signal-bar reversal (0bp obs->pricing drift, -12.0bp below bar close): control admits, shadow rejects.
    const p2DelayedSnapshot = {
      ...p2Fixture.snapshot,
      latestQuotes: {
        ...p2Fixture.snapshot.latestQuotes,
        [p2Sym]: { ...p2BaseQuote, bidPrice: 100.07, askPrice: 100.09 }, // mid 100.08 (-12.0bp below 100.20 bar close)
      },
      trades: p2Fixture.snapshot.trades.map((trade) => (trade.symbol === p2Sym ? { ...trade, price: 100.08 } : trade)),
    }
    expect(Result.isSuccess(compileJevEntry(p2Target, p2DelayedSnapshot, p2DelayedSnapshot))).toBe(true)
    const barRevCompared = Result.getOrThrow(
      compareJevEntryWithEvidenceShadow(
        p2Target,
        p2DelayedSnapshot,
        p2DelayedSnapshot,
        v59EvidenceDriftP2ReversalShadowCandidate,
      ),
    )
    expect(Result.isSuccess(barRevCompared.control)).toBe(true)
    expect(barRevCompared.comparison).toMatchObject({
      controlOutcome: 'ADMITTED',
      shadowOutcome: 'REJECTED',
      diverged: true,
      shadowRejectionKind: 'SIGNAL_BAR_REVERSAL',
      shadowRejectionReason: 'Jev signal-bar thesis reversal',
      shadowRejectedSymbol: p2Sym,
    })

    // 3. Wide-spread trade-anchored chase (+12bp): control admits (pre-17666), shadow rejects.
    const wideChaseObs = {
      ...p2Fixture.snapshot,
      latestQuotes: {
        ...p2Fixture.snapshot.latestQuotes,
        [p2Sym]: { ...p2BaseQuote, bidPrice: 99.3, askPrice: 101.1 }, // ~180bp wide IEX stub
      },
      trades: p2Fixture.snapshot.trades.map((trade) => (trade.symbol === p2Sym ? { ...trade, price: 100.2 } : trade)),
    }
    const wideChasePricing = {
      ...p2Fixture.snapshot,
      latestQuotes: {
        ...p2Fixture.snapshot.latestQuotes,
        [p2Sym]: { ...p2BaseQuote, bidPrice: 99.3, askPrice: 101.1 },
      },
      trades: p2Fixture.snapshot.trades.map((trade) => (trade.symbol === p2Sym ? { ...trade, price: 100.32 } : trade)), // +12.0bp chase
    }
    expect(Result.isSuccess(compileJevEntry(p2Target, wideChaseObs, wideChasePricing))).toBe(true)
    const wideChaseCompared = Result.getOrThrow(
      compareJevEntryWithEvidenceShadow(
        p2Target,
        wideChaseObs,
        wideChasePricing,
        v59EvidenceDriftP2ReversalShadowCandidate,
      ),
    )
    expect(Result.isSuccess(wideChaseCompared.control)).toBe(true)
    expect(wideChaseCompared.comparison).toMatchObject({
      controlOutcome: 'ADMITTED',
      shadowOutcome: 'REJECTED',
      diverged: true,
      shadowRejectionKind: 'POST_OBSERVATION_CHASE',
      shadowRejectionReason: 'Xenon entry quote drift',
      shadowRejectedSymbol: p2Sym,
    })

    // 4. Wide-IEX trade-anchored entry with small fresh-trade drift (+3.4bp): admitted by both.
    const wideOkPricing = {
      ...wideChaseObs,
      trades: p2Fixture.snapshot.trades.map((trade) => (trade.symbol === p2Sym ? { ...trade, price: 100.234 } : trade)),
    }
    const wideOkCompared = Result.getOrThrow(
      compareJevEntryWithEvidenceShadow(
        p2Target,
        wideChaseObs,
        wideOkPricing,
        v59EvidenceDriftP2ReversalShadowCandidate,
      ),
    )
    expect(Result.isSuccess(wideOkCompared.control)).toBe(true)
    expect(wideOkCompared.comparison).toMatchObject({
      controlOutcome: 'ADMITTED',
      shadowOutcome: 'ADMITTED',
      diverged: false,
      shadowRejectedSymbol: null,
    })

    // 5. Opening sleeve (F1/F3 at minute 1) pullback (-15bp reversal): admitted by both.
    const openFixture = makeV59Fixture({ minute: 1, shortAllowed: false, previousBucket: true })
    const openBatch = await runV59BatchWithStubClient(openFixture, (_symbol, req) =>
      Effect.succeed(makeV59Response(req)),
    )
    const openTarget = Result.getOrThrow(
      decideJevEntry({
        observation: openFixture.observation.payload,
        batchPlan: openBatch.plan,
        batchResult: openBatch.batchResult,
        decidedAt: openBatch.decidedAt,
      }),
    )
    const openSym = openTarget.selectedSymbols[0]!
    const openBaseQuote = openFixture.snapshot.latestQuotes[openSym]!
    const openObs = {
      ...openFixture.snapshot,
      latestQuotes: {
        ...openFixture.snapshot.latestQuotes,
        [openSym]: { ...openBaseQuote, bidPrice: 100.19, askPrice: 100.21 },
      },
    }
    const openPullback = {
      ...openFixture.snapshot,
      latestQuotes: {
        ...openFixture.snapshot.latestQuotes,
        [openSym]: { ...openBaseQuote, bidPrice: 100.04, askPrice: 100.06 }, // -15bp pullback
      },
      trades: openFixture.snapshot.trades.map((trade) =>
        trade.symbol === openSym ? { ...trade, price: 100.05 } : trade,
      ),
    }
    const openCompared = Result.getOrThrow(
      compareJevEntryWithEvidenceShadow(openTarget, openObs, openPullback, v59EvidenceDriftP2ReversalShadowCandidate),
    )
    expect(Result.isSuccess(openCompared.control)).toBe(true)
    expect(openCompared.comparison).toMatchObject({
      controlOutcome: 'ADMITTED',
      shadowOutcome: 'ADMITTED',
      diverged: false,
      shadowRejectedSymbol: null,
    })

    // 6. Tight-quote adverse chase (+12bp ask chase, no trade-anchored fallback): rejected by control and monotonically by shadow.
    const tightChasePricing = {
      ...p2ObsSnapshot,
      latestQuotes: {
        ...p2ObsSnapshot.latestQuotes,
        [p2Sym]: { ...p2BaseQuote, bidPrice: 100.31, askPrice: 100.33 }, // ~2bp spread, +12bp ask chase
      },
    }
    const tightChaseControl = compileJevEntry(p2Target, p2ObsSnapshot, tightChasePricing)
    expect(Result.isFailure(tightChaseControl)).toBe(true)
    if (Result.isFailure(tightChaseControl)) {
      expect(tightChaseControl.failure).toMatchObject({
        message: expect.stringContaining('Xenon entry quote drift'),
      })
    }
    const tightChaseCompared = Result.getOrThrow(
      compareJevEntryWithEvidenceShadow(
        p2Target,
        p2ObsSnapshot,
        tightChasePricing,
        v59EvidenceDriftP2ReversalShadowCandidate,
      ),
    )
    expect(Result.isFailure(tightChaseCompared.control)).toBe(true)
    expect(tightChaseCompared.comparison).toMatchObject({
      controlOutcome: 'REJECTED',
      shadowOutcome: 'REJECTED',
      diverged: false,
      controlRejectionReason: expect.stringContaining('Xenon entry quote drift'),
      shadowRejectedSymbol: null,
      symbols: [],
    })

    // 7. Protective stop crossed on v59: rejected by control and monotonically by shadow.
    const p2Plan = p2Target.exitPolicy.plans[p2Sym]!
    const stopPrice = Number(p2Plan.levels.stopPriceMicros) / 1_000_000
    const stopCrossedPricing = {
      ...p2ObsSnapshot,
      latestQuotes: {
        ...p2ObsSnapshot.latestQuotes,
        [p2Sym]: { ...p2BaseQuote, bidPrice: stopPrice - 0.02, askPrice: stopPrice },
      },
    }
    const stopCrossedCompared = Result.getOrThrow(
      compareJevEntryWithEvidenceShadow(
        p2Target,
        p2ObsSnapshot,
        stopCrossedPricing,
        v59EvidenceDriftP2ReversalShadowCandidate,
      ),
    )
    expect(Result.isFailure(stopCrossedCompared.control)).toBe(true)
    expect(stopCrossedCompared.comparison).toMatchObject({
      controlOutcome: 'REJECTED',
      shadowOutcome: 'REJECTED',
      diverged: false,
      controlRejectionReason: expect.stringContaining('protective stop crossed'),
      shadowRejectedSymbol: null,
      symbols: [],
    })

    // 8. Wide-spread trade-anchored entry with missing fresh trade: rejected by control and monotonically by shadow.
    const missingTradeSnapshot = {
      ...wideChaseObs,
      trades: wideChaseObs.trades.filter((trade) => trade.symbol !== p2Sym),
    }
    const missingTradeCompared = Result.getOrThrow(
      compareJevEntryWithEvidenceShadow(
        p2Target,
        missingTradeSnapshot,
        missingTradeSnapshot,
        v59EvidenceDriftP2ReversalShadowCandidate,
      ),
    )
    expect(Result.isFailure(missingTradeCompared.control)).toBe(true)
    expect(missingTradeCompared.comparison).toMatchObject({
      controlOutcome: 'REJECTED',
      shadowOutcome: 'REJECTED',
      diverged: false,
      shadowRejectedSymbol: null,
      symbols: [],
    })

    // 9. Wrong candidate scope (composite candidate on v59 target) fails closed.
    expect(
      Result.isFailure(
        compareJevEntryWithEvidenceShadow(
          p2Target,
          p2ObsSnapshot,
          p2ReversedPricing,
          compositeReversalDriftShadowCandidate,
        ),
      ),
    ).toBe(true)
  })

  test('v59 shadow candidate anchors P2_MID grace-window signal-bar reversal checks to the originating decision minute', async () => {
    const p2GraceFixture = makeV59Fixture({ minute: 181, shortAllowed: false, previousBucket: true })
    const p2GraceBatch = await runV59BatchWithStubClient(p2GraceFixture, (_symbol, req) =>
      Effect.succeed(makeV59Response(req)),
    )
    const p2GraceTarget = Result.getOrThrow(
      decideJevEntry({
        observation: p2GraceFixture.observation.payload,
        batchPlan: p2GraceBatch.plan,
        batchResult: p2GraceBatch.batchResult,
        decidedAt: p2GraceBatch.decidedAt,
      }),
    )
    const p2GraceSym = p2GraceTarget.selectedSymbols[0]!
    const p2GraceOpenMs = Date.parse(
      regularEquitySessions(p2GraceFixture.snapshot.manifest.calendar).find(
        (entry) => entry.date === p2GraceFixture.snapshot.manifest.sessionDate,
      )!.openAt,
    )
    const p2GraceBarMs = p2GraceOpenMs + 181 * 60_000
    const p2GraceBaseQuote = p2GraceFixture.snapshot.latestQuotes[p2GraceSym]!
    const p2GraceSnapshot = {
      ...p2GraceFixture.snapshot,
      bars: p2GraceFixture.snapshot.bars.map((bar) =>
        bar.symbol === p2GraceSym && Date.parse(bar.eventAt) === p2GraceBarMs ? { ...bar, close: 100.0 } : bar,
      ),
      latestQuotes: {
        ...p2GraceFixture.snapshot.latestQuotes,
        [p2GraceSym]: { ...p2GraceBaseQuote, bidPrice: 99.99, askPrice: 100.01 }, // 0bp vs m=181, -20bp vs origin m=180
      },
      trades: p2GraceFixture.snapshot.trades.map((trade) =>
        trade.symbol === p2GraceSym ? { ...trade, price: 100.0 } : trade,
      ),
    }
    expect(Result.isSuccess(compileJevEntry(p2GraceTarget, p2GraceSnapshot, p2GraceSnapshot))).toBe(true)
    const graceCompared = Result.getOrThrow(
      compareJevEntryWithEvidenceShadow(
        p2GraceTarget,
        p2GraceSnapshot,
        p2GraceSnapshot,
        v59EvidenceDriftP2ReversalShadowCandidate,
      ),
    )
    expect(Result.isSuccess(graceCompared.control)).toBe(true)
    expect(graceCompared.comparison).toMatchObject({
      mode: 'shadow',
      grantsLiveCapitalAuthority: false,
      controlOutcome: 'ADMITTED',
      shadowOutcome: 'REJECTED',
      diverged: true,
      shadowRejectionKind: 'SIGNAL_BAR_REVERSAL',
      shadowRejectionReason: 'Jev signal-bar thesis reversal',
      shadowRejectedSymbol: p2GraceSym,
    })
    expect(graceCompared.comparison.symbols).toMatchObject([
      {
        symbol: p2GraceSym,
        applicable: true,
        originatingSignalMinute: 180,
      },
    ])
  })

  test('waits for an admissible IEX cut when a producer timestamp is ahead of the Jev observation', async () => {
    const f = makeV59Fixture()
    const { snapshot, query, observedAt } = f
    const load = (cut: typeof snapshot) =>
      Effect.runPromise(
        loadNativeEntryObservation(
          {
            cycleId: f.draft.identity.cycleId,
            authorityGenerationHash: f.observation.payload.authorityGenerationHash,
            protocol: f.protocol,
            portfolio: f.portfolio,
            xenonHistory: f.observation.payload.xenonHistory!,
          },
          snapshot.manifest.rangeEndAt,
          Effect.succeed(cut),
        ).pipe(
          Effect.provideService(CandidateObservationStore, {
            record: () => Effect.die('unexpected observation write'),
            latestJevWindowEnd: () => Effect.succeed(Option.none()),
          }),
          Effect.result,
        ),
      )

    const future = observedAt.replace('Z', '000001Z')
    const latestBar = snapshot.bars.findLast((bar) => bar.symbol === 'AAPL')
    if (latestBar === undefined) throw new Error('Expected an AAPL bar')
    for (const raw of [
      { quotes: snapshot.quotes.map((quote) => ({ ...quote, eventAt: future, ingestedAt: observedAt })) },
      { trades: snapshot.trades.map((trade) => ({ ...trade, eventAt: future, ingestedAt: observedAt })) },
      { quotes: snapshot.quotes.map((quote) => ({ ...quote, ingestedAt: future })) },
      { trades: snapshot.trades.map((trade) => ({ ...trade, ingestedAt: future })) },
      { bars: snapshot.bars.map((bar) => (bar === latestBar ? { ...bar, ingestedAt: future } : bar)) },
    ]) {
      const verified = streamingFixtureFromRaw({ ...snapshot, ...raw }, query).snapshot
      expect(await load(verified)).toMatchObject({
        _tag: 'Failure',
        failure: { _tag: 'JevAwaitingEvidence', readiness: 'SNAPSHOT_STALE' },
      })
    }
    const onTime = streamingFixtureFromRaw(
      {
        ...snapshot,
        quotes: snapshot.quotes.map((quote) => ({ ...quote, eventAt: observedAt, ingestedAt: observedAt })),
      },
      query,
    ).snapshot
    expect(Result.isSuccess(await load(onTime))).toBe(true)
    expect(await load({ ...snapshot })).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'JevContractError', observationCheck: 'SNAPSHOT' },
    })
  })

  test('preserves v59 request identity and replay parity for stopped-out LONG and unshortable SHORT candidates', async () => {
    const base = makeV59Fixture({ trending: false, barVolume: 5_000, shortAllowed: true })
    const legs = Result.getOrThrow(xenonEntryOrdersWithFeatures(base.owned.verified, { graceMinutes: 2 }))
    const longSymbol = legs.find((l) => l.order.side === 'LONG')?.order.symbol
    const shortSymbol = legs.find((l) => l.order.side === 'SHORT')?.order.symbol
    expect(longSymbol).toBeDefined()
    expect(shortSymbol).toBeDefined()

    const portfolioWithLongCooldown = Result.getOrThrow(
      decodeJevPortfolio({
        purpose: JevPurpose.Entry,
        concurrentDisjointPositions: true,
        brokerState: base.portfolio.brokerState,
        sessionStoppedSides: [{ symbol: longSymbol!, side: 'LONG', stoppedAt: base.observedAt }],
      }),
    )
    const eligibility = { ...base.observation.payload.equityShortEligibility! }
    delete eligibility[shortSymbol!]
    const obs = Result.getOrThrow(
      makeJevObservation({
        cycleId: base.draft.identity.cycleId,
        authorityGenerationHash: 'c'.repeat(64),
        portfolio: portfolioWithLongCooldown,
        protocol: base.protocol,
        snapshot: base.snapshot,
        xenonHistory: base.observation.payload.xenonHistory!,
        equityShortEligibility: eligibility,
      }),
    )
    const owned = Result.getOrThrow(makeOwnedJevObservation({ ...obs.payload, snapshot: base.snapshot }))
    const expiresAt = new Date(Date.parse(base.observedAt) + base.protocol.inferenceValidityMs).toISOString()
    const live = Result.getOrThrow(prepareJevTradingSignalBatch(owned, expiresAt, JevBatchPlanVersion.V8))
    const replayed = Result.getOrThrow(
      reproduceJevTradingSignalBatch(JSON.parse(JSON.stringify(obs.payload)), JSON.parse(JSON.stringify(live.plan))),
    )
    expect(replayed.batchId).toBe(live.plan.batchId)
    expect(live.plan.candidates.find((c) => c.symbol === longSymbol)?.status).toBe(JevCandidatePlanStatus.Requested)
    expect(live.plan.candidates.find((c) => c.symbol === shortSymbol)?.status).toBe(JevCandidatePlanStatus.Requested)
    const fixtureWithState = { ...base, observation: obs, owned, portfolio: portfolioWithLongCooldown }
    const decidedLive = await decideOpening(fixtureWithState, shortSymbol!)
    const decidedReplayed = await decideOpening(fixtureWithState, shortSymbol!)
    expect(decidedReplayed.selectedSymbols).toEqual(decidedLive.selectedSymbols)
    expect(decidedReplayed.entryPlanRejections).toEqual(decidedLive.entryPlanRejections)
  })

  test('F1 hedge scales down against full planned directional basket when dirHeld && !hedgeHeld omits sibling legs', async () => {
    const base = makeV59Fixture({ trending: true, shortAllowed: true, barVolume: 5_000 })
    const legs = Result.getOrThrow(xenonEntryOrdersWithFeatures(base.owned.verified, { graceMinutes: 2 }))
    const dirLegs = legs.filter(({ order }) => order.tag !== 'F1_MEGA_HEDGE')
    const hedgeLeg = legs.find(({ order }) => order.tag === 'F1_MEGA_HEDGE')
    expect(dirLegs.length).toBeGreaterThanOrEqual(2)
    expect(hedgeLeg).toBeDefined()

    const filledDir = dirLegs[0]!
    const grace = makeV59Fixture({
      minute: 2,
      trending: true,
      shortAllowed: true,
      barVolume: 5_000,
      filledSymbol: filledDir.order.symbol,
      filledSide: filledDir.order.side,
    })
    const remaining = Result.getOrThrow(xenonEntryOrdersWithFeatures(grace.owned.verified, { graceMinutes: 2 }))
    expect(remaining.map(({ order }) => order.tag)).toEqual(['F1_MEGA_HEDGE'])

    const totalPlannedDirMicros = dirLegs.reduce((sum, { order }) => sum + order.notionalMicros, 0n)
    expect(totalPlannedDirMicros > filledDir.order.notionalMicros).toBe(true)

    const decision = await decideOpening(grace)
    const hedgeSymbol = hedgeLeg!.order.symbol
    const equityUsd = Number(grace.portfolio.brokerState.account.equityMicros) / 1_000_000
    const maxExpectedUsd =
      (Number(hedgeLeg!.order.notionalMicros) * Number(filledDir.order.notionalMicros)) /
      Number(totalPlannedDirMicros) /
      1_000_000
    const actualWeight = Math.abs(decision.targetWeights[hedgeSymbol] ?? 0)
    if (decision.selectedSymbols.length > 0) {
      expect(decision.selectedSymbols).toEqual([hedgeSymbol])
      // Scaled weight must reflect filledDir / fullPlannedDir, NOT 100% of full hedge notional.
      expect(actualWeight * equityUsd).toBeLessThanOrEqual(maxExpectedUsd + 500)
    } else {
      // Dropped legitimately when scaled hedge falls below minOrderNotionalUsd.
      expect(maxExpectedUsd).toBeLessThan(3_000)
      expect(decision.entryPlanRejections[hedgeSymbol]).toBe('NO_FUNDED_CANDIDATES')
    }
  })

  test('retained !reconciled F3_W1A skips an opposite-side held symbol and promotes the next eligible leg', async () => {
    const options = { trending: false, barVolume: 5_000, protocolDocument: retainedVetoV59Document }
    const base = makeV59Fixture(options)
    const plan = Result.getOrThrow(evaluateXenonPlanWithFullBasket(base.owned.verified, { graceMinutes: 2 }))
    const longs = plan.featureContexts.filter((ctx) => ctx.order.side === 'LONG').map((ctx) => ctx.order.symbol)
    expect(longs.length).toBeGreaterThanOrEqual(2)

    const requestsBySymbol = new Map<string, { request: V59XenonJevRequest; rawResponse: unknown }>()
    await runV59BatchWithStubClient(base, (symbol, request) => {
      const rawResponse = makeV59Response(request)
      requestsBySymbol.set(symbol, { request, rawResponse })
      return Effect.succeed(rawResponse)
    })

    const withPosition = makeV59Fixture({
      ...options,
      filledSymbol: longs[0],
      filledSide: 'SHORT',
    })
    const capacity = entryCapacity({
      protocol: withPosition.owned.verified.protocol,
      portfolio: withPosition.portfolio,
    })
    expect(capacity).not.toBeNull()
    const selection = Result.getOrThrow(
      selectFundedXenonBasket({ ...withPosition.owned.verified, xenonFilledSymbols: [] }, capacity!, plan, (symbol) =>
        requestsBySymbol.get(symbol),
      ),
    )
    expect(selection.entryPlanRejections[longs[0]!]).toBe('NO_FUNDED_CANDIDATES')
    expect(selection.selected).toHaveLength(1)
    expect(selection.selected[0]?.symbol).not.toBe(longs[0]!)
  })

  test('live F1 substitutes next eligible megacap hedge on single-symbol unshortability and pins it during grace', async () => {
    const base = makeV59Fixture({ minute: 1, trending: true, shortAllowed: true, barVolume: 5_000 })
    const eligibility = { ...base.observation.payload.equityShortEligibility! }
    delete eligibility['AAPL']
    const obs = Result.getOrThrow(
      makeJevObservation({
        cycleId: base.draft.identity.cycleId,
        authorityGenerationHash: 'b'.repeat(64),
        portfolio: base.portfolio,
        protocol: base.protocol,
        snapshot: base.snapshot,
        xenonHistory: base.observation.payload.xenonHistory!,
        equityShortEligibility: eligibility,
      }),
    )
    const owned = Result.getOrThrow(makeOwnedJevObservation({ ...obs.payload, snapshot: base.snapshot }))
    const fixture = { ...base, observation: obs, owned }
    const run = await runV59BatchWithStubClient(fixture, (_sym, req) => Effect.succeed(makeV59Response(req)))
    const requested = run.plan.candidates
      .filter((c) => c.status === JevCandidatePlanStatus.Requested)
      .map((c) => c.symbol)
      .sort()
    expect(requested).toEqual(['AMZN', 'INTC', 'NVDA', 'QQQ'])
    const replayed = Result.getOrThrow(
      reproduceJevTradingSignalBatch(JSON.parse(JSON.stringify(obs.payload)), JSON.parse(JSON.stringify(run.plan))),
    )
    expect(replayed.batchId).toBe(run.plan.batchId)
    const decided = Result.getOrThrow(
      decideJevEntry({
        observation: obs.payload,
        batchPlan: run.plan,
        batchResult: run.batchResult,
        decidedAt: run.decidedAt,
      }),
    )
    expect(decided.selectedSymbols).toEqual(['AMZN'])

    // Grace m=2: AMZN is already filled while #1 AAPL is eligible again -> AMZN remains pinned.
    const grace = makeV59Fixture({
      minute: 2,
      trending: true,
      shortAllowed: true,
      barVolume: 5_000,
      filledSymbol: 'AMZN',
      filledSide: 'SHORT',
    })
    const graceRun = await runV59BatchWithStubClient(grace, (_sym, req) => Effect.succeed(makeV59Response(req)))
    const graceRequested = graceRun.plan.candidates
      .filter((c) => c.status === JevCandidatePlanStatus.Requested)
      .map((c) => c.symbol)
      .sort()
    expect(graceRequested).toEqual(['INTC', 'NVDA', 'QQQ'])
    expect(graceRun.plan.candidates.find((c) => c.symbol === 'AMZN')).toMatchObject({
      status: JevCandidatePlanStatus.Excluded,
      reason: JevEntryExclusion.ConcurrentPositionOccupied,
    })
    const graceDecided = Result.getOrThrow(
      decideJevEntry({
        observation: grace.observation.payload,
        batchPlan: graceRun.plan,
        batchResult: graceRun.batchResult,
        decidedAt: graceRun.decidedAt,
      }),
    )
    expect(graceDecided.selectedSymbols).toHaveLength(1)
    expect(graceDecided.selectedSymbols[0]).not.toBe('AMZN')
  })

  test('live P2 promotes eligible semi/ETF peers on wide quote, pins filled replacement, preloads SHORT peers, and preserves active protocol hash', async () => {
    const base = makeV59Fixture({
      minute: 180,
      shortAllowed: true,
      barVolume: 5_000,
      quoteOverrides: {
        INTC: { bidPrice: 95, askPrice: 105 },
        QQQ: { bidPrice: 95, askPrice: 105 },
      },
    })
    const run = await runV59BatchWithStubClient(base, (_sym, req) => Effect.succeed(makeV59Response(req)))
    const requested = run.plan.candidates
      .filter((c) => c.status === JevCandidatePlanStatus.Requested)
      .map((c) => c.symbol)
      .sort()
    expect(requested).toEqual(['IWM', 'NVDA', 'SMH'])
    const replayed = Result.getOrThrow(
      reproduceJevTradingSignalBatch(
        JSON.parse(JSON.stringify(base.observation.payload)),
        JSON.parse(JSON.stringify(run.plan)),
      ),
    )
    expect(replayed.batchId).toBe(run.plan.batchId)
    const decided = Result.getOrThrow(
      decideJevEntry({
        observation: base.observation.payload,
        batchPlan: run.plan,
        batchResult: run.batchResult,
        decidedAt: run.decidedAt,
      }),
    )
    expect(decided.selectedSymbols).toHaveLength(1)

    // Grace m=181: promoted SMH is filled while INTC recovers -> SMH remains pinned for reconciliation.
    const grace = makeV59Fixture({
      minute: 181,
      shortAllowed: true,
      barVolume: 5_000,
      filledSymbol: 'SMH',
      filledSide: 'LONG',
    })
    const graceRun = await runV59BatchWithStubClient(grace, (_sym, req) => Effect.succeed(makeV59Response(req)))
    const graceRequested = graceRun.plan.candidates
      .filter((c) => c.status === JevCandidatePlanStatus.Requested)
      .map((c) => c.symbol)
      .sort()
    expect(graceRequested).toEqual(['NVDA', 'QQQ'])
    expect(graceRun.plan.candidates.find((c) => c.symbol === 'SMH')).toMatchObject({
      status: JevCandidatePlanStatus.Excluded,
      reason: JevEntryExclusion.ConcurrentPositionOccupied,
    })

    // runtime.ts preloads liquid semi/ETF peers on SHORT P2 windows and skips broker calls on LONG P2 windows.
    const loadP2Shorts = async (direction: 'LONG' | 'SHORT') => {
      const f = makeV59Fixture({ minute: 180, shortAllowed: true })
      const openMs = Date.parse(
        regularEquitySessions(
          f.snapshot.manifest.calendar as Exclude<typeof f.snapshot.manifest.calendar, { readonly kind: 'continuous' }>,
        ).find((entry) => entry.date === f.snapshot.manifest.sessionDate)!.openAt,
      )
      const { query } = nativeJevMarketInputs(JevPurpose.Entry, f.observedAt, candidateJevProtocolV59Document)
      const raw = makeIntradayMomentumTestSnapshot(
        f.protocol,
        query,
        Object.fromEntries(query.candidateSymbols.map((sym) => [sym, 0.002])),
        100,
        Object.fromEntries(query.candidateSymbols.map((sym) => [sym, 1_000])),
      )
      const snapshot = streamingFixtureFromRaw(
        {
          ...raw,
          bars: raw.bars.map((bar) => {
            const isStart = Date.parse(bar.eventAt) === openMs + 150 * 60_000
            return direction === 'SHORT'
              ? { ...bar, close: isStart ? 100.4 : 100.0, volume: 5_000 }
              : { ...bar, close: isStart ? 100.0 : 100.4, volume: 5_000 }
          }),
        },
        query,
      ).snapshot
      const calls: string[][] = []
      await Effect.runPromise(
        loadNativeEntryObservation(
          {
            cycleId: f.draft.identity.cycleId,
            authorityGenerationHash: f.observation.payload.authorityGenerationHash,
            protocol: f.protocol,
            portfolio: f.portfolio,
            xenonHistory: f.observation.payload.xenonHistory!,
          },
          snapshot.manifest.rangeEndAt,
          Effect.succeed(snapshot),
          (symbols) => {
            calls.push([...symbols])
            return Effect.succeed(f.observation.payload.equityShortEligibility!)
          },
        ).pipe(
          Effect.provideService(CandidateObservationStore, {
            record: () => Effect.die('unexpected write'),
            latestJevWindowEnd: () => Effect.succeed(Option.none()),
            readXenonWindow: () => Effect.succeed(null),
          }),
        ),
      )
      return calls.flat()
    }
    expect(await loadP2Shorts('SHORT')).toEqual(['AVGO', 'INTC', 'IWM', 'NVDA', 'QQQ', 'SMH'])
    expect(await loadP2Shorts('LONG')).toEqual([])

    // Active policy & protocol hashes remain 100% invariant.
    expect(v59EquityPolicyHash).toBe('4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89')
    expect(candidateJevProtocolV59Identity.protocolHash).toBe(
      'f6b0f64f33020871a350e2e053285d614e4d85f695616bf78362b6578673d452',
    )
  })

  test('P2 regression: pins substituted LONG F1 hedge during negative-macro grace eligibility preload', async () => {
    const base = makeV59Fixture({
      minute: 2,
      trending: true,
      shortAllowed: true,
      barVolume: 5_000,
      filledSymbol: 'AMZN',
      filledSide: 'LONG',
    })
    const openMs = Date.parse(
      regularEquitySessions(
        base.snapshot.manifest.calendar as Exclude<
          typeof base.snapshot.manifest.calendar,
          { readonly kind: 'continuous' }
        >,
      ).find((entry) => entry.date === base.snapshot.manifest.sessionDate)!.openAt,
    )
    const { query } = nativeJevMarketInputs(JevPurpose.Entry, base.observedAt, candidateJevProtocolV59Document)
    const raw = makeIntradayMomentumTestSnapshot(
      base.protocol,
      query,
      Object.fromEntries(query.candidateSymbols.map((sym) => [sym, 0.002])),
      100,
      Object.fromEntries(query.candidateSymbols.map((sym) => [sym, 1_000])),
    )
    // Negative opening move so F1 fires SHORT directional legs with a LONG megacap hedge.
    const snapshot = streamingFixtureFromRaw(
      {
        ...raw,
        bars: raw.bars.map((bar) => {
          const isBar0 = Date.parse(bar.eventAt) === openMs
          return {
            ...bar,
            open: isBar0 ? 100.4 : 100.0,
            high: isBar0 ? 100.4 : 100.1,
            low: 99.9,
            close: 100.0,
            volume: 5_000,
          }
        }),
      },
      query,
    ).snapshot
    // Negative macro trend over prior 10 sessions (`110 - i` instead of `90 + i`).
    const negHistory = base.observation.payload.xenonHistory!.map((day, i) => ({
      ...day,
      symbols: Object.fromEntries(
        Object.entries(day.symbols).map(([sym, entry]) => [sym, { ...entry, close: 110 - i }]),
      ),
    }))
    const amznPos = base.portfolio.brokerState.positions.find((p) => p.symbol === 'AMZN')!
    const protectionIntentId = '9'.repeat(64)
    const baseState = {
      ...base.portfolio.brokerState,
      orders: [
        {
          ...base.portfolio.brokerState.orders[0]!,
          brokerOrderId: 'broker-stop-amzn',
          clientOrderId: 'client-stop-amzn',
          intentId: protectionIntentId,
          symbol: 'AMZN',
          side: OrderSide.Sell,
          orderType: OrderType.StopLimit,
          status: OrderStatus.New,
          quantityAtoms: amznPos.quantityAtoms,
          filledQuantityAtoms: '0',
        },
      ],
    }
    const stateHash = Result.getOrThrow(reconciledStateHash(baseState))
    const gracePortfolio = Result.getOrThrow(
      decodeJevPortfolio({
        ...base.portfolio,
        brokerState: {
          ...baseState,
          reconciliation: { ...baseState.reconciliation, expectedHash: stateHash, observedHash: stateHash },
        },
      }),
    )
    const calls: string[][] = []
    await Effect.runPromise(
      loadNativeEntryObservation(
        {
          cycleId: base.draft.identity.cycleId,
          authorityGenerationHash: base.observation.payload.authorityGenerationHash,
          protocol: base.protocol,
          portfolio: gracePortfolio,
          xenonHistory: negHistory,
        },
        snapshot.manifest.rangeEndAt,
        Effect.succeed(snapshot),
        (symbols) => {
          calls.push([...symbols])
          return Effect.succeed(base.observation.payload.equityShortEligibility!)
        },
      ).pipe(
        Effect.provideService(CandidateObservationStore, {
          record: () => Effect.die('unexpected write'),
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
          readXenonWindow: () =>
            Effect.succeed([
              {
                cycleId: 'f'.repeat(64),
                symbol: 'AMZN',
                authorityGenerationHash: base.observation.payload.authorityGenerationHash,
                protectionIntentIds: [protectionIntentId],
              },
            ]),
        }),
      ),
    )
    expect(calls.flat()).toEqual(['AVGO', 'INTC', 'IWM', 'NVDA', 'QQQ', 'SMH'])
  })

  test('P1 regression: preserves cryptographic replay of legacy pre-substitution v59 batch plans and rejects forged plans', async () => {
    const fixture = makeV59Fixture({
      barVolume: 5_000,
      blockedOpening: true,
      quoteOverrides: {
        NFLX: { bidPrice: 58.71, askPrice: 61.35 },
        TSLA: { bidPrice: 381.13, askPrice: 410 },
      },
    })
    const liveRun = await runV59BatchWithStubClient(fixture, (_sym, req) => Effect.succeed(makeV59Response(req)))
    const livePlan = liveRun.plan
    // Build the exact legacy pre-substitution batch plan (NFLX excluded for Spread; TSLA and AMZN excluded for DeterministicSignal).
    const legacyCandidates = livePlan.candidates.map((candidate) => {
      if (candidate.symbol === 'NFLX') {
        return {
          status: JevCandidatePlanStatus.Excluded as const,
          symbol: candidate.symbol,
          reason: JevEntryExclusion.Spread,
          message: 'Verified entry quote exceeds the maximum spread',
        }
      }
      if (candidate.symbol === 'AMZN') {
        return {
          status: JevCandidatePlanStatus.Excluded as const,
          symbol: candidate.symbol,
          reason: JevEntryExclusion.DeterministicSignal,
          message: 'No Xenon v2d candidate leg for this window',
        }
      }
      return candidate
    })
    const { batchId: _ignored, ...material } = livePlan
    const legacyMaterial = { ...material, candidates: legacyCandidates }
    const legacyPlan = {
      ...legacyMaterial,
      batchId: Result.getOrThrow(canonicalHashV1Result(legacyMaterial)),
    }
    expect(legacyPlan.batchId).not.toBe(livePlan.batchId)

    const serializedObs = JSON.parse(JSON.stringify(fixture.observation.payload))
    const reproduced = Result.getOrThrow(reproduceJevTradingSignalBatch(serializedObs, legacyPlan))
    expect(reproduced.batchId).toBe(legacyPlan.batchId)
    expect(Result.getOrThrow(reproduceJevTradingSignalBatchEvidence(serializedObs, legacyPlan)).plan.batchId).toBe(
      legacyPlan.batchId,
    )

    // Each legacy requested candidate verifies via reproduceJevRequestFromObservation.
    for (const candidate of legacyCandidates) {
      if (candidate.status === JevCandidatePlanStatus.Requested) {
        expect(
          Result.getOrThrow(reproduceJevRequestFromObservation(candidate.request, serializedObs)).requestHash,
        ).toBe(candidate.request.requestHash)
      }
    }

    // Legacy batch decision reproduces STRICT_HEDGE_PRESERVING empty selection (no unhedged directional legs).
    const { resultHash: _rh, ...resMaterial } = {
      ...liveRun.batchResult,
      batchId: legacyPlan.batchId,
      candidates: liveRun.batchResult.candidates.map((entry) =>
        entry.symbol === 'AMZN' ? { status: JevCandidateResultStatus.Excluded as const, symbol: 'AMZN' } : entry,
      ),
    }
    const legacyBatchResult = {
      ...resMaterial,
      resultHash: Result.getOrThrow(canonicalHashV1Result(resMaterial)),
    }
    expect(
      Result.getOrThrow(
        decideJevEntry({
          observation: serializedObs,
          batchPlan: legacyPlan,
          batchResult: legacyBatchResult,
          decidedAt: liveRun.decidedAt,
        }),
      ).selectedSymbols,
    ).toEqual([])

    // Tampered/forged batch plan (dropping QQQ and rehashing) MUST still fail closed!
    const forgedCandidates = legacyCandidates.map((candidate) =>
      candidate.symbol === 'QQQ'
        ? {
            status: JevCandidatePlanStatus.Excluded as const,
            symbol: 'QQQ',
            reason: JevEntryExclusion.DeterministicSignal,
            message: 'No Xenon v2d candidate leg for this window',
          }
        : candidate,
    )
    const forgedMaterial = { ...material, candidates: forgedCandidates }
    const forgedPlan = { ...forgedMaterial, batchId: Result.getOrThrow(canonicalHashV1Result(forgedMaterial)) }
    expect(Result.isFailure(reproduceJevTradingSignalBatch(serializedObs, forgedPlan))).toBe(true)
  })

  test('P2 regression: scales live F1 hedge against the unfiltered directional total when substitutes are exhausted', async () => {
    const full = makeV59Fixture({ minute: 1, trending: true, shortAllowed: true, barVolume: 5_000 })
    const fullPlan = Result.getOrThrow(evaluateXenonPlanWithFullBasket(full.owned.verified, { graceMinutes: 2 }))
    const fullEnters = fullPlan.fullOriginatingOrders.filter((o) => o.action === 'ENTER')
    const fullHedge = fullEnters.find((o) => o.tag === 'F1_MEGA_HEDGE')!
    const fullDirMicros = fullEnters
      .filter((o) => o.tag.startsWith('F1_') && o.tag !== 'F1_MEGA_HEDGE')
      .reduce((sum, o) => sum + o.notionalMicros, 0n)

    // Leave only NVDA eligible on the directional side by widening every other semi and both ETFs.
    const wide = { bidPrice: 95, askPrice: 105 }
    const restricted = makeV59Fixture({
      minute: 1,
      trending: true,
      shortAllowed: true,
      barVolume: 5_000,
      quoteOverrides: {
        INTC: wide,
        SMH: wide,
        AVGO: wide,
        AMD: wide,
        MU: wide,
        MRVL: wide,
        COHR: wide,
        QQQ: wide,
        IWM: wide,
      },
    })
    const run = await runV59BatchWithStubClient(restricted, (_sym, req) => Effect.succeed(makeV59Response(req)))
    const requested = run.plan.candidates
      .filter((c) => c.status === JevCandidatePlanStatus.Requested)
      .map((c) => c.symbol)
      .sort()
    expect(requested).toEqual(['AAPL', 'NVDA'])

    const decided = Result.getOrThrow(
      decideJevEntry({
        observation: restricted.observation.payload,
        batchPlan: run.plan,
        batchResult: run.batchResult,
        decidedAt: run.decidedAt,
      }),
    )
    expect(decided.selectedSymbols).toEqual(['AAPL'])
    const nvdaOrder = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(restricted.owned.verified, {
        graceMinutes: 2,
        eligibleCandidate: (sym) => sym === 'AAPL' || sym === 'NVDA',
      }),
    )
      .fullOriginatingOrders.filter((o) => o.action === 'ENTER')
      .find((o) => o.symbol === 'NVDA')!
    const aaplPlan = decided.exitPolicy.plans['AAPL']!
    const entryPriceMicros = BigInt(
      'minimumEntryPriceMicros' in aaplPlan.levels
        ? aaplPlan.levels.minimumEntryPriceMicros
        : aaplPlan.levels.maximumEntryPriceMicros,
    )
    const expectedHedgeNotionalMicros = (fullHedge.notionalMicros * nvdaOrder.notionalMicros) / fullDirMicros
    const maxAllowedShares = expectedHedgeNotionalMicros / entryPriceMicros
    const actualShares = BigInt(aaplPlan.maximumQuantityAtoms) / 1_000_000_000n
    // Hedge shares MUST reflect the proportionally scaled notional (~1/3), NOT the full unscaled F1 hedge.
    expect(actualShares).toBeLessThanOrEqual(maxAllowedShares + 1n)
    expect(actualShares).toBeLessThan(fullHedge.notionalMicros / entryPriceMicros / 2n)
  })
})
