import { describe, expect, test } from 'bun:test'
import { Clock, Effect, Layer, Option, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { prepareOpeningHedge, replayOpeningHedge } from '../../tools/jev/opening-hedge'
import { xenonWindowProtocolHash } from '../db/candidate-observation-postgres'
import { makeInitialCycle } from '../cycle/store/decisions'
import { prepareObservePlanner } from '../observe-composition/decision-builder'
import { recordedPlanMatches } from '../shadow-decision-contract/streaming-pricing-verification'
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
import { decideJevEntry, selectJevEntryCandidates } from './decision'
import { entryInferenceFixtureLayer } from './entry-inference.test-support'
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
  candidateJevProtocolV59UnclampedEntryDocument,
  candidateJevProtocolV59UnclampedEntryIdentity,
  decodeChartJevProtocol,
  decodeJevProtocol,
  jevBehaviorHash,
  retainedVetoV59Document,
  usesUnclampedXenonEntryLimits,
  v58EquityPolicyHash,
  v59EquityPolicyHash,
  v59UnclampedEntryEquityPolicyHash,
} from './protocol'
import { tradeAnchoredEntryPolicyForProtocol, usesReconciledXenonBaskets, usesXenonVetoes } from './protocol-schema'
import { v59UnclampedXenonTradeAnchoredEntryPolicy } from './v47-equity-policy'
import { matchesQualifyingJevProtocolIdentity } from './protocol'
import { deriveExecutionIntentPricing } from '../execution/intent-pricing'
import { TimeInForce } from '../execution/contracts'
import { JevResolutionStatus, makeJevResolution } from './resolution'
import { compileJevEntry, loadNativeEntryObservation } from './runtime'
import {
  prepareJevTradingSignalBatch,
  reproduceJevRequestFromObservation,
  reproduceJevTradingSignalBatch,
} from './trading-signals'
import {
  lintV59XenonJevRequest,
  v59XenonJevPolicyHash,
  type V59XenonJevRequest,
  type V59XenonJevResponse,
} from './v59-xenon-jev-questions'
import { evaluateXenonGraceAntiChaseGuard, XENON_V59_GRACE_ANTI_CHASE_MAX_DRIFT_BPS } from './xenon-orders'
import { isRollingXenonMinute } from '../strategy/xenon-intraday-core/policy'
import { originatingXenonDecisionMinute, xenonEntryOrdersWithFeatures } from './xenon-signals'
import { JevBatchPlanVersion } from './batch'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'

const makeV59Fixture = (options?: {
  readonly protocolDocument?:
    | typeof candidateJevProtocolV59Document
    | typeof candidateJevProtocolV59UnclampedEntryDocument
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
      reason: JevEntryExclusion.Spread,
    })
    expect([...originalHashes.keys()].sort()).toEqual(['NVDA', 'QQQ', 'SMH'])
    expect(
      Result.getOrThrow(
        decideJevEntry({
          observation: observation.payload,
          batchPlan: original.plan,
          batchResult: original.batchResult,
          decidedAt: original.decidedAt,
        }),
      ).selectedSymbols,
    ).toEqual([])
    const run = replayOpeningHedge(observation)
    expect(run.baseline.map((o) => o.symbol)).toEqual(['NFLX', 'NVDA', 'SMH', 'QQQ'])
    expect(run.baseline[0]).toMatchObject({ side: 'SHORT', tag: 'F1_MEGA_HEDGE' })
    expect(run.rejected).toEqual({ NFLX: 'spread', TSLA: 'spread' })
    expect(run.coverage).toEqual({ baseline: false, ranked: true })
    expect(run.requests.map((r) => r.symbol)).toEqual(['AMZN', 'NVDA', 'SMH', 'QQQ'])
    for (const { symbol, requestHash } of run.requests.slice(1)) expect(originalHashes.get(symbol)).toBe(requestHash)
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

    // 2. Hedge (AAPL) passes Jev but fails ShortLiquidityGatePolicyV2 (prior-1m volume=1000 -> 250sh cap < ~300sh)
    //    AND when shortAllowed=false -> ZERO unhedged directional legs!
    for (const opts of [
      { minute: 1, shortAllowed: false, barVolume: 5_000 },
      { minute: 1, shortAllowed: true, barVolume: 1_000 },
    ]) {
      const blockedFixture = makeV59Fixture(opts)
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
    }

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

  test('candidateJevProtocolV59UnclampedEntryDocument preserves live v59 mandate and prevents post-Jev choke', async () => {
    expect(v59UnclampedEntryEquityPolicyHash).not.toBe(v59EquityPolicyHash)
    expect(candidateJevProtocolV59UnclampedEntryIdentity.protocolHash).not.toBe(
      candidateJevProtocolV59Identity.protocolHash,
    )
    const decoded = Result.getOrThrow(decodeChartJevProtocol(candidateJevProtocolV59UnclampedEntryDocument))
    expect(Result.isSuccess(decodeJevProtocol(candidateJevProtocolV59UnclampedEntryDocument))).toBe(true)
    expect(
      matchesQualifyingJevProtocolIdentity(decoded, candidateJevProtocolV59UnclampedEntryIdentity.protocolHash),
    ).toBe(true)
    expect(matchesQualifyingJevProtocolIdentity(decoded, candidateJevProtocolV59Identity.protocolHash)).toBe(false)
    expect(usesReconciledXenonBaskets(decoded)).toBe(true)
    expect(usesXenonVetoes(decoded)).toBe(true)
    expect(usesUnclampedXenonEntryLimits(decoded)).toBe(true)
    expect(tradeAnchoredEntryPolicyForProtocol(decoded)).toBe(v59UnclampedXenonTradeAnchoredEntryPolicy)

    // Compare post-Jev +1 cent ask drift on a tight spread end-to-end through compileJevEntry + deriveExecutionIntentPricing.
    const driftAskUp = (snapshot: ReturnType<typeof makeV59Fixture>['snapshot'], symbol: string) => ({
      ...snapshot,
      latestQuotes: {
        ...snapshot.latestQuotes,
        [symbol]: {
          ...snapshot.latestQuotes[symbol]!,
          askPrice: Number((snapshot.latestQuotes[symbol]!.askPrice + 0.01).toFixed(2)),
        },
      },
    })

    const clampedFixture = makeV59Fixture({
      protocolDocument: candidateJevProtocolV59Document,
      minute: 180,
      shortAllowed: false,
      previousBucket: true,
    })
    const clampedBatch = await runV59BatchWithStubClient(clampedFixture, (_, req) =>
      Effect.succeed(makeV59Response(req)),
    )
    const clampedTarget = Result.getOrThrow(
      decideJevEntry({
        observation: clampedFixture.observation.payload,
        batchPlan: clampedBatch.plan,
        batchResult: clampedBatch.batchResult,
        decidedAt: clampedBatch.decidedAt,
      }),
    )
    expect(clampedTarget.selectedSymbols).toHaveLength(1)
    const symbol = clampedTarget.selectedSymbols[0]!
    const clampedPricingSnap = driftAskUp(clampedFixture.snapshot, symbol)
    const clampedCompiled = Result.getOrThrow(
      compileJevEntry(clampedTarget, clampedFixture.snapshot, clampedPricingSnap),
    )
    const clampedPlan = clampedTarget.exitPolicy.plans[symbol]!
    const clampedCeiling =
      clampedPlan.levels.schemaVersion === 'bayn.jev-strategy-exit-plan.v4'
        ? BigInt(clampedPlan.levels.maximumEntryPriceMicros!)
        : 0n
    const clampedDriftedAsk = BigInt(clampedCompiled.askPriceMicros[symbol]!)
    const clampedPricing = Result.getOrThrow(
      deriveExecutionIntentPricing({
        symbol,
        side: OrderSide.Buy,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: BigInt(clampedCompiled.maximumBuyQuantityAtoms[symbol]!),
        referencePriceMicros: clampedDriftedAsk,
        limitSlippageBps: 10n,
        maximumBuyPriceMicros: clampedCeiling,
      }),
    )
    // Clamped v59 chokes the execution limit below the live drifted ask (unfillable non-marketable limit).
    expect(clampedPricing.expectedExecutionPriceMicros).toBeLessThan(clampedDriftedAsk)

    const unclampedFixture = makeV59Fixture({
      protocolDocument: candidateJevProtocolV59UnclampedEntryDocument,
      minute: 180,
      shortAllowed: false,
      previousBucket: true,
    })
    const unclampedBatch = await runV59BatchWithStubClient(unclampedFixture, (_, req) =>
      Effect.succeed(makeV59Response(req)),
    )
    const unclampedTarget = Result.getOrThrow(
      decideJevEntry({
        observation: unclampedFixture.observation.payload,
        batchPlan: unclampedBatch.plan,
        batchResult: unclampedBatch.batchResult,
        decidedAt: unclampedBatch.decidedAt,
      }),
    )
    expect(unclampedTarget.selectedSymbols[0]).toBe(symbol)
    const unclampedPricingSnap = driftAskUp(unclampedFixture.snapshot, symbol)
    const unclampedCompiled = Result.getOrThrow(
      compileJevEntry(unclampedTarget, unclampedFixture.snapshot, unclampedPricingSnap),
    )
    const unclampedPlan = unclampedTarget.exitPolicy.plans[symbol]!
    const unclampedCeiling =
      unclampedPlan.levels.schemaVersion === 'bayn.jev-strategy-exit-plan.v4'
        ? BigInt(unclampedPlan.levels.maximumEntryPriceMicros!)
        : 0n
    const unclampedDriftedAsk = BigInt(unclampedCompiled.askPriceMicros[symbol]!)
    const unclampedPricing = Result.getOrThrow(
      deriveExecutionIntentPricing({
        symbol,
        side: OrderSide.Buy,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: BigInt(unclampedCompiled.maximumBuyQuantityAtoms[symbol]!),
        referencePriceMicros: unclampedDriftedAsk,
        limitSlippageBps: 10n,
        maximumBuyPriceMicros: unclampedCeiling,
      }),
    )
    // Unclamped v59 keeps the execution limit marketable at/above the drifted ask and within the 10bp ceiling.
    expect(unclampedPricing.expectedExecutionPriceMicros).toBeGreaterThanOrEqual(unclampedDriftedAsk)
    expect(unclampedPricing.expectedExecutionPriceMicros).toBeLessThanOrEqual(unclampedCeiling)
  })

  test('xenonWindowProtocolHash resolves and isolates v58, v59 clamped, and v59 unclamped identities', () => {
    const v58 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV58Document))
    const v59 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV59Document))
    const v59Unclamped = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV59UnclampedEntryDocument))
    expect(xenonWindowProtocolHash(v58)).toBe(candidateJevProtocolV58Identity.protocolHash)
    expect(xenonWindowProtocolHash(v59)).toBe(candidateJevProtocolV59Identity.protocolHash)
    expect(xenonWindowProtocolHash(v59Unclamped)).toBe(candidateJevProtocolV59UnclampedEntryIdentity.protocolHash)
    expect(xenonWindowProtocolHash(v59Unclamped)).not.toBe(candidateJevProtocolV59Identity.protocolHash)
    // Tampered equityPolicyHash must fail closed (null) instead of falling back to v58/v59.
    expect(xenonWindowProtocolHash({ ...v59Unclamped, equityPolicyHash: '0'.repeat(64) })).toBeNull()
  })

  test('v59 unclamped full path handles wide-spread LONG/SHORT, tight-to-wide transition, and caps >10bp adverse drift', async () => {
    const decideUnclamped = async (fixture: ReturnType<typeof makeV59Fixture>) => {
      const batch = await runV59BatchWithStubClient(fixture, (_, req) => Effect.succeed(makeV59Response(req)))
      return Result.getOrThrow(
        decideJevEntry({
          observation: fixture.observation.payload,
          batchPlan: batch.plan,
          batchResult: batch.batchResult,
          decidedAt: batch.decidedAt,
        }),
      )
    }

    // 1. Wide-spread LONG (>5bp spread, ~12bp): compileJevEntry sets unclamped tradeAnchoredDecision and
    //    deriveExecutionIntentPricing with limitSlippageBps=0n yields the exact inward-quantized +10bp limit.
    const baseLong = makeV59Fixture({
      protocolDocument: candidateJevProtocolV59UnclampedEntryDocument,
      minute: 180,
      shortAllowed: false,
      previousBucket: true,
    })
    const baseLongTarget = await decideUnclamped(baseLong)
    expect(baseLongTarget.selectedSymbols).toHaveLength(1)
    const longSym = baseLongTarget.selectedSymbols[0]!
    const baseLongTrade = baseLong.snapshot.trades.findLast((t) => t.symbol === longSym)!
    const wideBid = Number((baseLongTrade.price - 0.05).toFixed(2))
    const wideAsk = Number((baseLongTrade.price + 0.07).toFixed(2))
    const wideLongFixture = makeV59Fixture({
      protocolDocument: candidateJevProtocolV59UnclampedEntryDocument,
      minute: 180,
      shortAllowed: false,
      previousBucket: true,
      quoteOverrides: { [longSym]: { bidPrice: wideBid, askPrice: wideAsk } },
    })
    const wideLongTarget = await decideUnclamped(wideLongFixture)
    expect(wideLongTarget.selectedSymbols[0]).toBe(longSym)
    const wideLongCompiled = Result.getOrThrow(
      compileJevEntry(wideLongTarget, wideLongFixture.snapshot, wideLongFixture.snapshot),
    )
    const wideLongTa = wideLongCompiled.tradeAnchoredDecisions?.[longSym]
    expect(wideLongTa).toBeDefined()
    expect(wideLongTa?.admitted).toBe(true)
    expect(wideLongTa?.recoveredFromWideIexSpread).toBe(true)
    expect(wideLongTa?.clampedToDisplayedQuote).toBe(false)
    const wideLongPlan = wideLongTarget.exitPolicy.plans[longSym]!
    expect(wideLongPlan.levels.schemaVersion).toBe('bayn.jev-strategy-exit-plan.v4')
    const wideLongCeiling =
      wideLongPlan.levels.schemaVersion === 'bayn.jev-strategy-exit-plan.v4'
        ? BigInt(wideLongPlan.levels.maximumEntryPriceMicros!)
        : 0n
    const wideLongExpected = (BigInt(Math.round(baseLongTrade.price * 1_000_000)) * 10_010n) / 10_000n
    const wideLongQuantized = (wideLongExpected / 10_000n) * 10_000n
    expect(BigInt(wideLongTa!.entryLimitPriceMicros!)).toBe(wideLongQuantized)
    expect(wideLongCeiling).toBe(wideLongQuantized)
    const wideLongPricing = Result.getOrThrow(
      deriveExecutionIntentPricing({
        symbol: longSym,
        side: OrderSide.Buy,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: BigInt(wideLongCompiled.maximumBuyQuantityAtoms[longSym]!),
        referencePriceMicros: BigInt(wideLongCompiled.askPriceMicros[longSym]!),
        limitSlippageBps: 0n,
        maximumBuyPriceMicros: wideLongCeiling,
      }),
    )
    expect(wideLongPricing.expectedExecutionPriceMicros).toBe(wideLongQuantized)

    // 2. Tight-to-wide transition: tight obs quote sets +10bp ceiling; wide pricing quote evaluates
    //    trade-anchored pricing and remains bounded by the observation ceiling.
    const tightObsQuote = baseLong.snapshot.latestQuotes[longSym]!
    const tightObsCeiling =
      baseLongTarget.exitPolicy.plans[longSym]!.levels.schemaVersion === 'bayn.jev-strategy-exit-plan.v4'
        ? BigInt(baseLongTarget.exitPolicy.plans[longSym]!.levels.maximumEntryPriceMicros!)
        : 0n
    const tightToWideSnap = {
      ...baseLong.snapshot,
      latestQuotes: {
        ...baseLong.snapshot.latestQuotes,
        [longSym]: {
          ...tightObsQuote,
          bidPrice: Number((tightObsQuote.bidPrice - 0.06).toFixed(2)),
          askPrice: Number((tightObsQuote.askPrice + 0.06).toFixed(2)),
        },
      },
    }
    const tightToWideCompiled = Result.getOrThrow(compileJevEntry(baseLongTarget, baseLong.snapshot, tightToWideSnap))
    expect(tightToWideCompiled.tradeAnchoredDecisions?.[longSym]?.clampedToDisplayedQuote).toBe(false)
    const tightToWidePricing = Result.getOrThrow(
      deriveExecutionIntentPricing({
        symbol: longSym,
        side: OrderSide.Buy,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: BigInt(tightToWideCompiled.maximumBuyQuantityAtoms[longSym]!),
        referencePriceMicros: BigInt(tightToWideCompiled.askPriceMicros[longSym]!),
        limitSlippageBps: 0n,
        maximumBuyPriceMicros: tightObsCeiling,
      }),
    )
    expect(tightToWidePricing.expectedExecutionPriceMicros).toBeLessThanOrEqual(tightObsCeiling)

    // 3. Negative control: post-Jev +25bp adverse ask drift MUST still be capped at +10bp observation ceiling.
    const chasedAsk = Number((tightObsQuote.askPrice * 1.0025).toFixed(2))
    const chasedSnap = {
      ...baseLong.snapshot,
      latestQuotes: {
        ...baseLong.snapshot.latestQuotes,
        [longSym]: {
          ...tightObsQuote,
          askPrice: chasedAsk,
        },
      },
    }
    const chasedCompiled = Result.getOrThrow(compileJevEntry(baseLongTarget, baseLong.snapshot, chasedSnap))
    const chasedPricing = Result.getOrThrow(
      deriveExecutionIntentPricing({
        symbol: longSym,
        side: OrderSide.Buy,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: BigInt(chasedCompiled.maximumBuyQuantityAtoms[longSym]!),
        referencePriceMicros: BigInt(chasedCompiled.askPriceMicros[longSym]!),
        limitSlippageBps: 10n,
        maximumBuyPriceMicros: tightObsCeiling,
      }),
    )
    expect(chasedPricing.expectedExecutionPriceMicros).toBe(tightObsCeiling)
    expect(chasedPricing.expectedExecutionPriceMicros).toBeLessThan(BigInt(Math.round(chasedAsk * 1_000_000)))

    // 4. Wide-spread SHORT (>5bp spread): inward-quantized UP -10bp floor honored end-to-end.
    const baseShort = makeV59Fixture({
      protocolDocument: candidateJevProtocolV59UnclampedEntryDocument,
      minute: 180,
      shortAllowed: true,
      previousBucket: true,
    })
    const baseShortTarget = await decideUnclamped(baseShort)
    const shortSym = baseShortTarget.selectedSymbols.find(
      (s) => baseShortTarget.exitPolicy.plans[s]?.levels.schemaVersion === 'bayn.jev-short-strategy-exit-plan.v1',
    )
    if (shortSym !== undefined) {
      const shortTrade = baseShort.snapshot.trades.findLast((t) => t.symbol === shortSym)!
      const wideShortFixture = makeV59Fixture({
        protocolDocument: candidateJevProtocolV59UnclampedEntryDocument,
        minute: 180,
        shortAllowed: true,
        previousBucket: true,
        quoteOverrides: {
          [shortSym]: {
            bidPrice: Number((shortTrade.price - 0.08).toFixed(2)),
            askPrice: Number((shortTrade.price + 0.08).toFixed(2)),
          },
        },
      })
      const wideShortTarget = await decideUnclamped(wideShortFixture)
      const shortPlan = wideShortTarget.exitPolicy.plans[shortSym]!
      expect(shortPlan.levels.schemaVersion).toBe('bayn.jev-short-strategy-exit-plan.v1')
      const wideShortCompiled = Result.getOrThrow(
        compileJevEntry(wideShortTarget, wideShortFixture.snapshot, wideShortFixture.snapshot),
      )
      const wideShortTa = wideShortCompiled.tradeAnchoredDecisions?.[shortSym]
      expect(wideShortTa?.admitted).toBe(true)
      expect(wideShortTa?.clampedToDisplayedQuote).toBe(false)
      const rawShortFloor = (BigInt(Math.round(shortTrade.price * 1_000_000)) * 9_990n + 9_999n) / 10_000n
      const quantizedShortFloor = ((rawShortFloor + 9_999n) / 10_000n) * 10_000n
      expect(BigInt(wideShortTa!.entryLimitPriceMicros!)).toBe(quantizedShortFloor)
      const shortFloor =
        shortPlan.levels.schemaVersion === 'bayn.jev-short-strategy-exit-plan.v1'
          ? BigInt(shortPlan.levels.minimumEntryPriceMicros)
          : 0n
      expect(shortFloor).toBe(quantizedShortFloor)
      const wideShortPricing = Result.getOrThrow(
        deriveExecutionIntentPricing({
          symbol: shortSym,
          side: OrderSide.Sell,
          orderType: OrderType.Limit,
          timeInForce: TimeInForce.Day,
          quantityAtoms: BigInt(wideShortCompiled.maximumSellQuantityAtoms[shortSym]!),
          referencePriceMicros: BigInt(wideShortCompiled.bidPriceMicros[shortSym]!),
          limitSlippageBps: 0n,
          minimumSellPriceMicros: shortFloor,
        }),
      )
      expect(wideShortPricing.expectedExecutionPriceMicros).toBe(quantizedShortFloor)
    }
  })
})
