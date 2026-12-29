import { describe, expect, test } from 'bun:test'
import { Effect, Layer, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { canonicalHashV1Result } from '../hash'
import { regularEquitySessions } from '../market-hours'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { isShortExitPlan } from '../strategy/funded-exit-plan'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { JevBatchPlanVersion, JevCandidatePlanStatus, JevCandidateResultStatus, makeJevBatchResult } from './batch'
import { decideJevEntry } from './decision'
import { entryInferenceFixtureLayer } from './entry-inference.test-support'
import {
  isXenonMiddayContinuationPlan,
  JEV_ENTRY_DRIFT_TIGHT_QUOTE_MAX_SPREAD_BPS,
  v59EvidenceDriftP2ReversalPolicy,
} from './entry-invalidation'
import { JevOutcome, makeJevEvaluationReceipt } from './evidence'
import {
  nativeJevBatchResult,
  nativeJevCycleDraft,
  nativeJevDecisionEvidence,
  nativeJevFixture,
  nativeJevMarketInputs,
  xenonOpeningPortfolioAt,
} from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { JevPurpose } from './portfolio'
import {
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
  defaultJevProtocolDocument,
} from './protocol'
import { JevResolutionStatus, makeJevResolution } from './resolution'
import { compileJevEntry, JevAwaitingEvidence, jevPricingQuery } from './runtime'
import { makeJevTradingSignalBatch, prepareJevTradingSignalBatch } from './trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import type { V59XenonJevRequest } from './v59-xenon-jev-questions'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import { isXenonPaperParityV2Protocol } from './xenon-orders'
import { originatingXenonDecisionMinute } from './xenon-signals'

const makeV59Fixture = (options?: {
  readonly protocolDocument?: typeof candidateJevProtocolV59Document | typeof candidateJevProtocolV60Document
  readonly minute?: number
  readonly shortAllowed?: boolean
  readonly barVolume?: number
  readonly quoteOverrides?: Record<string, { bidPrice?: number; askPrice?: number; bidSize?: number; askSize?: number }>
  readonly tradePriceOverrides?: Record<string, number>
}) => {
  const minute = options?.minute ?? 1
  const shortAllowed = options?.shortAllowed ?? true
  const document = options?.protocolDocument ?? candidateJevProtocolV59Document
  const origin = originatingXenonDecisionMinute(minute, 2, document) ?? minute
  const { calendar, sessionDate } = streamingFixtureRequest()
  const open = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!.openAt
  const openMs = Date.parse(open)
  const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
  const portfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = portfolio.brokerState.account.accountId
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, document)
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    query,
    perSymbol(() => 0.002),
    100,
    perSymbol(() => 1_000),
  )
  const patchTrade = <T extends (typeof raw.trades)[number]>(trade: T): T => {
    const override = options?.tradePriceOverrides?.[trade.symbol]
    return override === undefined ? trade : { ...trade, price: override }
  }
  const { snapshot } = streamingFixtureFromRaw(
    {
      ...raw,
      quotes: raw.quotes.map((quote) => ({
        ...quote,
        ...options?.quoteOverrides?.[quote.symbol],
      })),
      trades: [
        ...raw.trades.map((trade) => ({
          ...patchTrade(trade),
          eventAt: new Date(Date.parse(observedAt) - 3_000).toISOString(),
          ingestedAt: new Date(Date.parse(observedAt) - 3_000).toISOString(),
        })),
        ...raw.trades.map((trade) => ({
          ...patchTrade(trade),
          sourceOffset: String(Number(trade.sourceOffset) + raw.trades.length),
        })),
      ],
      bars: raw.bars.map((bar) => ({
        ...bar,
        close: Date.parse(bar.eventAt) === openMs + (origin - 30) * 60_000 ? 100 : 100.2,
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
  return { snapshot, observation, owned, portfolio, protocol, draft, observedAt, openMs }
}

const runV59Batch = async (fixture: ReturnType<typeof makeV59Fixture>) => {
  const expiresAt = new Date(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs).toISOString()
  const prepared = Result.getOrThrow(prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8))
  const { plan } = prepared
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
        const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request))
        const v59Req = built.jevRequest as V59XenonJevRequest
        const response = makeV59Response(v59Req)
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
        const completedAt = new Date(startedMs + 150).toISOString()
        const receipt = Result.getOrThrow(
          makeJevEvaluationReceipt(req, {
            schemaVersion: 'bayn.jev-evaluation-receipt.v3',
            requestId: req.requestId,
            startedAt,
            completedAt,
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
        out.push({
          status: JevCandidateResultStatus.Resolved as const,
          symbol: candidate.symbol,
          requestId: req.requestId,
          receipt,
          resolution,
        })
      }
      return out
    }).pipe(Effect.provide(Layer.mergeAll(entryInferenceFixtureLayer, TestClock.layer()))),
  )
  const decidedAt = new Date(startedMs + 200).toISOString()
  const batchResult = Result.getOrThrow(
    makeJevBatchResult(plan, {
      schemaVersion: 'bayn.jev-batch-result.v1',
      batchId: plan.batchId,
      completedAt: decidedAt,
      candidates,
    }),
  )
  return { plan, batchResult, decidedAt }
}

const makeV50Target = (bidPrice: number, askPrice: number) => {
  const fixture = nativeJevFixture(undefined, undefined, undefined, {
    ...defaultJevProtocolDocument,
    candidateSymbols: ['AAPL'],
  })
  const retained = nativeJevDecisionEvidence(fixture)
  const batchPlan = Result.getOrThrow(
    makeJevTradingSignalBatch({
      observation: retained.observation,
      expiresAt: retained.batchPlan.expiresAt,
      planVersion: JevBatchPlanVersion.V8,
    }),
  )
  const decision = Result.getOrThrow(
    decideJevEntry({
      ...retained,
      batchPlan,
      batchResult: nativeJevBatchResult(batchPlan, retained.decidedAt),
    }),
  )
  const pricingAt = new Date(Date.parse(decision.decidedAt) + 100).toISOString()
  const query = Result.getOrThrow(
    jevPricingQuery(fixture.draft, fixture.protocol, fixture.snapshot.manifest.calendar, pricingAt, ['AAPL']),
  )
  const { snapshot: pricing } = streamingFixtureFromRaw(
    {
      ...fixture.snapshot,
      quotes: fixture.snapshot.quotes.map((quote) =>
        quote.symbol === 'AAPL' ? { ...quote, bidPrice, askPrice, bidSize: 100, askSize: 100 } : quote,
      ),
    },
    query,
  )
  return { fixture, decision, pricing }
}

describe('V60 PAPER default evidence-drift guard and protocol scoping', () => {
  test('v59EvidenceDriftP2ReversalPolicy exposes the exact frozen contract values', () => {
    expect(Object.isFrozen(v59EvidenceDriftP2ReversalPolicy)).toBe(true)
    expect(v59EvidenceDriftP2ReversalPolicy).toEqual({
      policyId: 'jev-v59-evidence-drift-p2-reversal.v1',
      targetScope: 'v59_xenon',
      maximumTightQuoteSpreadBps: JEV_ENTRY_DRIFT_TIGHT_QUOTE_MAX_SPREAD_BPS,
      enforceSpreadImmuneChase: true,
      maximumChaseDriftBps: 10,
      reversalScope: 'xenon_p2_midday_only',
      maximumReversalDriftBps: 10,
      enforceOriginatingSignalBarReversal: true,
    })
  })

  test('isXenonPaperParityV2Protocol strictly scopes to v59/v60 PAPER', () => {
    expect(isXenonPaperParityV2Protocol({ schemaVersion: 'bayn.jev.protocol.v60' })).toBe(true)
    expect(isXenonPaperParityV2Protocol({ schemaVersion: 'bayn.jev.protocol.v59' })).toBe(true)
    expect(isXenonPaperParityV2Protocol({ schemaVersion: 'bayn.jev.protocol.v58' })).toBe(false)
    expect(isXenonPaperParityV2Protocol({ schemaVersion: 'bayn.jev.protocol.v50' })).toBe(false)
    expect(isXenonPaperParityV2Protocol({ schemaVersion: 'bayn.jev.protocol.unknown' })).toBe(false)
  })

  test('evidence-drift guard runs unconditionally on v60 PAPER without touching v59 or non-Xenon/LIVE protocols', async () => {
    // P2_MID (minute 180)
    const p2V59Fixture = makeV59Fixture({ minute: 180, shortAllowed: false })
    const p2V59Batch = await runV59Batch(p2V59Fixture)
    const p2V59Target = Result.getOrThrow(
      decideJevEntry({
        observation: p2V59Fixture.observation.payload,
        batchPlan: p2V59Batch.plan,
        batchResult: p2V59Batch.batchResult,
        decidedAt: p2V59Batch.decidedAt,
      }),
    )
    const p2Fixture = makeV59Fixture({
      protocolDocument: candidateJevProtocolV60Document,
      minute: 180,
      shortAllowed: false,
    })
    const p2Batch = await runV59Batch(p2Fixture)
    const p2Target = Result.getOrThrow(
      decideJevEntry({
        observation: p2Fixture.observation.payload,
        batchPlan: p2Batch.plan,
        batchResult: p2Batch.batchResult,
        decidedAt: p2Batch.decidedAt,
      }),
    )
    expect(p2Target.selectedSymbols.length).toBeGreaterThan(0)
    const p2Sym = p2Target.selectedSymbols[0]!
    const p2BaseQuote = p2Fixture.snapshot.latestQuotes[p2Sym]!

    // 1. P2_MID post-observation tight-quote reversal (-11.2bp): v59 admits, v60 rejects.
    const p2Obs = {
      ...p2Fixture.snapshot,
      latestQuotes: {
        ...p2Fixture.snapshot.latestQuotes,
        [p2Sym]: { ...p2BaseQuote, bidPrice: 100.19, askPrice: 100.21 },
      },
    }
    const p2Reversed = {
      ...p2Fixture.snapshot,
      latestQuotes: {
        ...p2Fixture.snapshot.latestQuotes,
        [p2Sym]: { ...p2BaseQuote, bidPrice: 100.045, askPrice: 100.13 },
      },
      trades: p2Fixture.snapshot.trades.map((trade) =>
        trade.symbol === p2Sym ? { ...trade, price: 100.0875 } : trade,
      ),
    }
    expect(Result.isSuccess(compileJevEntry(p2V59Target, p2Obs, p2Reversed))).toBe(true)
    const revOn = compileJevEntry(p2Target, p2Obs, p2Reversed)
    expect(Result.isFailure(revOn)).toBe(true)
    if (Result.isFailure(revOn)) {
      expect(revOn.failure).toBeInstanceOf(JevAwaitingEvidence)
      if (revOn.failure instanceof JevAwaitingEvidence) {
        expect(revOn.failure.message).toContain('POST_OBSERVATION_REVERSAL')
        expect(revOn.failure.message).toContain('Jev post-observation thesis reversal')
        expect(revOn.failure.readiness).toBe(DecisionReadinessReason.NoEligibleCandidate)
      }
    }

    // 2. P2_MID delayed-observation signal-bar reversal (0bp obs->pricing, -12bp below bar close): v59 admits, v60 rejects.
    const p2Delayed = {
      ...p2Fixture.snapshot,
      latestQuotes: {
        ...p2Fixture.snapshot.latestQuotes,
        [p2Sym]: { ...p2BaseQuote, bidPrice: 100.07, askPrice: 100.09 },
      },
      trades: p2Fixture.snapshot.trades.map((trade) => (trade.symbol === p2Sym ? { ...trade, price: 100.08 } : trade)),
    }
    expect(Result.isSuccess(compileJevEntry(p2V59Target, p2Delayed, p2Delayed))).toBe(true)
    const barRevOn = compileJevEntry(p2Target, p2Delayed, p2Delayed)
    expect(Result.isFailure(barRevOn)).toBe(true)
    if (Result.isFailure(barRevOn)) {
      expect(barRevOn.failure).toBeInstanceOf(JevAwaitingEvidence)
      if (barRevOn.failure instanceof JevAwaitingEvidence) {
        expect(barRevOn.failure.message).toContain('SIGNAL_BAR_REVERSAL')
      }
    }

    // 3. P2_MID grace-window signal-bar reversal (minute 181 vs origin 180): v59 admits, v60 rejects.
    const p2V59Grace = makeV59Fixture({ minute: 181, shortAllowed: false })
    const p2V59GraceBatch = await runV59Batch(p2V59Grace)
    const p2V59GraceTarget = Result.getOrThrow(
      decideJevEntry({
        observation: p2V59Grace.observation.payload,
        batchPlan: p2V59GraceBatch.plan,
        batchResult: p2V59GraceBatch.batchResult,
        decidedAt: p2V59GraceBatch.decidedAt,
      }),
    )
    const p2Grace = makeV59Fixture({
      protocolDocument: candidateJevProtocolV60Document,
      minute: 181,
      shortAllowed: false,
    })
    const p2GraceBatch = await runV59Batch(p2Grace)
    const p2GraceTarget = Result.getOrThrow(
      decideJevEntry({
        observation: p2Grace.observation.payload,
        batchPlan: p2GraceBatch.plan,
        batchResult: p2GraceBatch.batchResult,
        decidedAt: p2GraceBatch.decidedAt,
      }),
    )
    expect(p2GraceTarget.selectedSymbols.length).toBeGreaterThan(0)
    const gSym = p2GraceTarget.selectedSymbols[0]!
    const gBarMs = p2Grace.openMs + 181 * 60_000
    const gQuote = p2Grace.snapshot.latestQuotes[gSym]!
    const p2GraceSnap = {
      ...p2Grace.snapshot,
      bars: p2Grace.snapshot.bars.map((bar) =>
        bar.symbol === gSym && Date.parse(bar.eventAt) === gBarMs ? { ...bar, close: 100.0 } : bar,
      ),
      latestQuotes: { ...p2Grace.snapshot.latestQuotes, [gSym]: { ...gQuote, bidPrice: 99.99, askPrice: 100.01 } },
      trades: p2Grace.snapshot.trades.map((trade) => (trade.symbol === gSym ? { ...trade, price: 100.0 } : trade)),
    }
    expect(Result.isSuccess(compileJevEntry(p2V59GraceTarget, p2GraceSnap, p2GraceSnap))).toBe(true)
    const graceRevOn = compileJevEntry(p2GraceTarget, p2GraceSnap, p2GraceSnap)
    expect(Result.isFailure(graceRevOn)).toBe(true)
    if (Result.isFailure(graceRevOn)) {
      expect(graceRevOn.failure).toBeInstanceOf(JevAwaitingEvidence)
      if (graceRevOn.failure instanceof JevAwaitingEvidence) {
        expect(graceRevOn.failure.message).toContain('SIGNAL_BAR_REVERSAL')
      }
    }

    // 4. Wide-spread trade-anchored chase (+12bp): v59 admits, v60 rejects.
    const wideObs = {
      ...p2Fixture.snapshot,
      latestQuotes: {
        ...p2Fixture.snapshot.latestQuotes,
        [p2Sym]: { ...p2BaseQuote, bidPrice: 99.3, askPrice: 101.1 },
      },
      trades: p2Fixture.snapshot.trades.map((trade) => (trade.symbol === p2Sym ? { ...trade, price: 100.2 } : trade)),
    }
    const wideChase = {
      ...wideObs,
      trades: p2Fixture.snapshot.trades.map((trade) => (trade.symbol === p2Sym ? { ...trade, price: 100.32 } : trade)),
    }
    expect(Result.isSuccess(compileJevEntry(p2V59Target, wideObs, wideChase))).toBe(true)
    const wideChaseOn = compileJevEntry(p2Target, wideObs, wideChase)
    expect(Result.isFailure(wideChaseOn)).toBe(true)
    if (Result.isFailure(wideChaseOn)) {
      expect(wideChaseOn.failure).toBeInstanceOf(JevAwaitingEvidence)
      if (wideChaseOn.failure instanceof JevAwaitingEvidence) {
        expect(wideChaseOn.failure.message).toContain('POST_OBSERVATION_CHASE')
        expect(wideChaseOn.failure.message).toContain('Xenon entry quote drift')
      }
    }

    // 5. Wide-spread small drift (+3.4bp): BOTH admit.
    const wideSmall = {
      ...wideObs,
      trades: p2Fixture.snapshot.trades.map((trade) => (trade.symbol === p2Sym ? { ...trade, price: 100.234 } : trade)),
    }
    expect(Result.isSuccess(compileJevEntry(p2V59Target, wideObs, wideSmall))).toBe(true)
    expect(Result.isSuccess(compileJevEntry(p2Target, wideObs, wideSmall))).toBe(true)

    // 6. Opening sleeve (minute 1) pullback (-15bp): BOTH admit.
    const openV59Fixture = makeV59Fixture({ minute: 1, shortAllowed: true, barVolume: 5_000 })
    const openV59Batch = await runV59Batch(openV59Fixture)
    const openV59Target = Result.getOrThrow(
      decideJevEntry({
        observation: openV59Fixture.observation.payload,
        batchPlan: openV59Batch.plan,
        batchResult: openV59Batch.batchResult,
        decidedAt: openV59Batch.decidedAt,
      }),
    )
    const openFixture = makeV59Fixture({
      protocolDocument: candidateJevProtocolV60Document,
      minute: 1,
      shortAllowed: true,
      barVolume: 5_000,
    })
    const openBatch = await runV59Batch(openFixture)
    const openTarget = Result.getOrThrow(
      decideJevEntry({
        observation: openFixture.observation.payload,
        batchPlan: openBatch.plan,
        batchResult: openBatch.batchResult,
        decidedAt: openBatch.decidedAt,
      }),
    )
    expect(openTarget.selectedSymbols.length).toBeGreaterThan(0)
    const openSym = openTarget.selectedSymbols[0]!
    const openPlan = openTarget.exitPolicy.plans[openSym]!
    expect(isXenonMiddayContinuationPlan(openPlan)).toBe(false)
    const openShort = isShortExitPlan(openPlan)
    const openQuote = openFixture.snapshot.latestQuotes[openSym]!
    const openObs = {
      ...openFixture.snapshot,
      latestQuotes: {
        ...openFixture.snapshot.latestQuotes,
        [openSym]: { ...openQuote, bidPrice: 100.19, askPrice: 100.21 },
      },
    }
    const openPullback = {
      ...openFixture.snapshot,
      latestQuotes: {
        ...openFixture.snapshot.latestQuotes,
        [openSym]: openShort
          ? { ...openQuote, bidPrice: 100.34, askPrice: 100.36 }
          : { ...openQuote, bidPrice: 100.04, askPrice: 100.06 },
      },
      trades: openFixture.snapshot.trades.map((trade) =>
        trade.symbol === openSym ? { ...trade, price: openShort ? 100.35 : 100.05 } : trade,
      ),
    }
    expect(Result.isSuccess(compileJevEntry(openV59Target, openObs, openPullback))).toBe(true)
    expect(Result.isSuccess(compileJevEntry(openTarget, openObs, openPullback))).toBe(true)

    // 7. Monotonic preservation of baseline rejections on v60.
    const tightChase = {
      ...p2Obs,
      latestQuotes: { ...p2Obs.latestQuotes, [p2Sym]: { ...p2BaseQuote, bidPrice: 100.31, askPrice: 100.33 } },
    }
    expect(Result.isFailure(compileJevEntry(p2Target, p2Obs, tightChase))).toBe(true)
    const stopPrice = Number(p2Target.exitPolicy.plans[p2Sym]!.levels.stopPriceMicros) / 1_000_000
    const stopCrossed = {
      ...p2Obs,
      latestQuotes: {
        ...p2Obs.latestQuotes,
        [p2Sym]: { ...p2BaseQuote, bidPrice: stopPrice - 0.02, askPrice: stopPrice },
      },
    }
    expect(Result.isFailure(compileJevEntry(p2Target, p2Obs, stopCrossed))).toBe(true)
    const missingTrade = { ...wideObs, trades: wideObs.trades.filter((trade) => trade.symbol !== p2Sym) }
    expect(Result.isFailure(compileJevEntry(p2Target, missingTrade, missingTrade))).toBe(true)

    // 8. Scope guard: non-Xenon / LIVE-capable v50 target with -12bp drop admits cleanly.
    const v50 = makeV50Target(99.88, 99.9)
    expect(Result.isSuccess(compileJevEntry(v50.decision, v50.fixture.snapshot, v50.pricing))).toBe(true)
  }, 15_000)
})
