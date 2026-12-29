import { describe, expect, test } from 'bun:test'
import { Effect, Layer, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { OrderSide, OrderType, TimeInForce } from '../execution/contracts'
import { deriveExecutionIntentPricing } from '../execution/intent-pricing'
import { defaultBaynFeatureFlags } from '../feature-flags/catalog'
import { canonicalHashV1Result } from '../hash'
import { regularEquitySessions } from '../market-hours'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { isShortExitPlan } from '../strategy/funded-exit-plan'
import { planXenonProtectiveBracket, type XenonPlannedEnterOrder } from '../strategy/xenon-intraday-core/signals'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { JevBatchPlanVersion, JevCandidatePlanStatus, JevCandidateResultStatus, makeJevBatchResult } from './batch'
import { decideJevEntry } from './decision'
import { entryCapacity } from './entry-capacity'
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
import { JevPurpose, decodeJevPortfolio } from './portfolio'
import { candidateJevProtocolV59Document, defaultJevProtocolDocument } from './protocol'
import { JevResolutionStatus, makeJevResolution } from './resolution'
import { compileJevEntry, JevAwaitingEvidence, jevPricingQuery } from './runtime'
import { makeJevTradingSignalBatch, prepareJevTradingSignalBatch } from './trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import type { V59XenonJevRequest } from './v59-xenon-jev-questions'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import { fundV59Order } from './xenon-basket'
import { xenonEntryFixture } from './xenon-entry.test-support'
import {
  fundXenonEntry,
  isXenonPaperParityV2Protocol,
  resolveXenonTradeAnchoredEntryPolicy,
  v59MarketableTightTradeAnchoredEntryPolicy,
  v59XenonTradeAnchoredEntryPolicy,
  type XenonEntryFeatureFlags,
} from './xenon-orders'
import { originatingXenonDecisionMinute, xenonEntryOrders, xenonEntryOrdersWithFeatures } from './xenon-signals'

const plentyOfShares = () => 1_000_000n

const makeFlags = (overrides: Partial<XenonEntryFeatureFlags>): XenonEntryFeatureFlags => ({
  ...defaultBaynFeatureFlags,
  ...overrides,
})

const fixtureFunding = (shortAllowed: boolean, minute = 1, bidSize = 1_000) => {
  const { snapshot, observation, portfolio, protocol } = xenonEntryFixture(shortAllowed, minute, bidSize)
  const fundingObservation = {
    protocol,
    snapshot,
    portfolio,
    ...(observation.payload.equityShortEligibility === undefined
      ? {}
      : { equityShortEligibility: observation.payload.equityShortEligibility }),
  }
  const signalObservation = {
    snapshot,
    portfolio,
    ...(observation.payload.xenonHistory === undefined ? {} : { xenonHistory: observation.payload.xenonHistory }),
  }
  return { snapshot, observation, portfolio, protocol, fundingObservation, signalObservation }
}

const makeV59Fixture = (options?: {
  readonly minute?: number
  readonly shortAllowed?: boolean
  readonly barVolume?: number
  readonly quoteOverrides?: Record<string, { bidPrice?: number; askPrice?: number; bidSize?: number; askSize?: number }>
  readonly tradePriceOverrides?: Record<string, number>
}) => {
  const minute = options?.minute ?? 1
  const shortAllowed = options?.shortAllowed ?? true
  const document = candidateJevProtocolV59Document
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

const entryLimitOf = (entry: NonNullable<Result.Result.Success<ReturnType<typeof fundXenonEntry>>>): string => {
  const levels = entry.exitPlan.levels
  return 'minimumEntryPriceMicros' in levels ? levels.minimumEntryPriceMicros : levels.maximumEntryPriceMicros
}

describe('v59/v60 PAPER entry feature flags', () => {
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

  test('isXenonPaperParityV2Protocol and resolveXenonTradeAnchoredEntryPolicy strictly scope to v59/v60 PAPER', () => {
    expect(isXenonPaperParityV2Protocol({ schemaVersion: 'bayn.jev.protocol.v59' })).toBe(true)
    expect(isXenonPaperParityV2Protocol({ schemaVersion: 'bayn.jev.protocol.v58' })).toBe(false)
    expect(isXenonPaperParityV2Protocol({ schemaVersion: 'bayn.jev.protocol.v50' })).toBe(false)
    expect(isXenonPaperParityV2Protocol({ schemaVersion: 'bayn.jev.protocol.unknown' })).toBe(false)

    const on = makeFlags({ xenonTightQuoteUnclampedEntry: true })
    const off = makeFlags({ xenonTightQuoteUnclampedEntry: false })
    expect(
      resolveXenonTradeAnchoredEntryPolicy(
        v59XenonTradeAnchoredEntryPolicy,
        { schemaVersion: 'bayn.jev.protocol.v59' },
        off,
      ),
    ).toBe(v59XenonTradeAnchoredEntryPolicy)
    expect(
      resolveXenonTradeAnchoredEntryPolicy(
        v59XenonTradeAnchoredEntryPolicy,
        { schemaVersion: 'bayn.jev.protocol.v59' },
        undefined,
      ),
    ).toBe(v59XenonTradeAnchoredEntryPolicy)
    expect(
      resolveXenonTradeAnchoredEntryPolicy(
        v59XenonTradeAnchoredEntryPolicy,
        { schemaVersion: 'bayn.jev.protocol.v59' },
        on,
      ),
    ).toBe(v59MarketableTightTradeAnchoredEntryPolicy)
    // Non-v59/v60 PAPER protocols remain strictly unchanged even when flag ON.
    expect(
      resolveXenonTradeAnchoredEntryPolicy(
        v59XenonTradeAnchoredEntryPolicy,
        { schemaVersion: 'bayn.jev.protocol.v58' },
        on,
      ),
    ).toBe(v59XenonTradeAnchoredEntryPolicy)
    expect(
      resolveXenonTradeAnchoredEntryPolicy(
        v59XenonTradeAnchoredEntryPolicy,
        { schemaVersion: 'bayn.jev.protocol.v50' },
        on,
      ),
    ).toBe(v59XenonTradeAnchoredEntryPolicy)
  })

  test('xenonTightQuoteUnclampedEntry unclamps tight LONG and SHORT quotes on v59 PAPER while keeping wide quotes, grace anti-chase, stale fallback, cooldown, and non-v59 intact', () => {
    const v59 = makeV59Fixture({ minute: 1, shortAllowed: true })
    const v59Contexts = Result.getOrThrow(xenonEntryOrdersWithFeatures(v59.owned.verified, { graceMinutes: 2 }))
    const longOrder = v59Contexts.find((ctx) => ctx.order.side === 'LONG')!.order
    const shortOrder = v59Contexts.find((ctx) => ctx.order.side === 'SHORT')!.order
    const v59FundingBase = {
      protocol: v59.protocol,
      snapshot: v59.snapshot,
      portfolio: v59.portfolio,
      ...(v59.observation.payload.equityShortEligibility === undefined
        ? {}
        : { equityShortEligibility: v59.observation.payload.equityShortEligibility }),
    }
    const baseOpts = { executionParityMode: 'v59_bundle_l1_l2t10_l3_g2' as const }
    const offFlags = makeFlags({ xenonTightQuoteUnclampedEntry: false })
    const onFlags = makeFlags({ xenonTightQuoteUnclampedEntry: true })

    // Tight quotes (<= 5bp) for both LONG and SHORT
    const patchTight = (symbol: string, bidPrice: number, askPrice: number, tradePrice: number, volume?: number) => ({
      ...v59FundingBase,
      snapshot: {
        ...v59.snapshot,
        latestQuotes: {
          ...v59.snapshot.latestQuotes,
          [symbol]: { ...v59.snapshot.latestQuotes[symbol]!, bidPrice, askPrice, bidSize: 500, askSize: 500 },
        },
        trades: v59.snapshot.trades.map((trade) => (trade.symbol === symbol ? { ...trade, price: tradePrice } : trade)),
        ...(volume === undefined
          ? {}
          : { bars: v59.snapshot.bars.map((bar) => (bar.symbol === symbol ? { ...bar, volume } : bar)) }),
      },
    })

    const longTightObs = patchTight(longOrder.symbol, 100.18, 100.2, 100.19)
    const longDefault = Result.getOrThrow(fundXenonEntry(longTightObs, longOrder, plentyOfShares, baseOpts))!
    const longOff = Result.getOrThrow(
      fundXenonEntry(longTightObs, longOrder, plentyOfShares, { ...baseOpts, featureFlags: offFlags }),
    )!
    const longOn = Result.getOrThrow(
      fundXenonEntry(longTightObs, longOrder, plentyOfShares, { ...baseOpts, featureFlags: onFlags }),
    )!
    expect(longOff).toEqual(longDefault)
    expect(longOff.tradeAnchoredEntryDecision?.clampedToDisplayedQuote).toBe(true)
    expect(entryLimitOf(longOff)).toBe('100200000')
    expect(longOn.tradeAnchoredEntryDecision?.clampedToDisplayedQuote).toBe(false)
    expect(entryLimitOf(longOn)).toBe('100300000')

    const shortTightObs = patchTight(shortOrder.symbol, 100.18, 100.2, 100.19, 5_000)
    const shortDefault = Result.getOrThrow(fundXenonEntry(shortTightObs, shortOrder, plentyOfShares, baseOpts))!
    const shortOff = Result.getOrThrow(
      fundXenonEntry(shortTightObs, shortOrder, plentyOfShares, { ...baseOpts, featureFlags: offFlags }),
    )!
    const shortOn = Result.getOrThrow(
      fundXenonEntry(shortTightObs, shortOrder, plentyOfShares, { ...baseOpts, featureFlags: onFlags }),
    )!
    expect(shortOff).toEqual(shortDefault)
    expect(shortOff.tradeAnchoredEntryDecision?.clampedToDisplayedQuote).toBe(true)
    expect(entryLimitOf(shortOff)).toBe('100180000')
    expect(shortOn.tradeAnchoredEntryDecision?.clampedToDisplayedQuote).toBe(false)
    expect(entryLimitOf(shortOn)).toBe('100080000')

    // Wide IEX quote (> 5bp): remains trade-anchored with identical pricing/exitPlan (only policy/receipt hashes differ).
    const longWideObs = patchTight(longOrder.symbol, 99.3, 101.1, 100.2)
    const wideOff = Result.getOrThrow(
      fundXenonEntry(longWideObs, longOrder, plentyOfShares, { ...baseOpts, featureFlags: offFlags }),
    )!
    const wideOn = Result.getOrThrow(
      fundXenonEntry(longWideObs, longOrder, plentyOfShares, { ...baseOpts, featureFlags: onFlags }),
    )!
    expect(wideOn.exitPlan).toEqual(wideOff.exitPlan)
    expect(wideOn.weight).toBe(wideOff.weight)
    expect(wideOn.tradeAnchoredEntryDecision?.recoveredFromWideIexSpread).toBe(true)
    expect(wideOn.tradeAnchoredEntryDecision?.clampedToDisplayedQuote).toBe(false)
    expect(wideOn.tradeAnchoredEntryDecision?.entryLimitPriceMicros).toBe(
      wideOff.tradeAnchoredEntryDecision?.entryLimitPriceMicros,
    )
    expect(wideOn.tradeAnchoredEntryDecision?.anchorPriceMicros).toBe(
      wideOff.tradeAnchoredEntryDecision?.anchorPriceMicros,
    )
    expect(wideOn.tradeAnchoredEntryDecision?.policyHash).not.toBe(wideOff.tradeAnchoredEntryDecision?.policyHash)

    // Grace anti-chase switches reference from trade (+20bp <= 25bp, admitted OFF) to displayed touch (+30bp > 25bp, rejected ON).
    const graceObs = patchTight(longOrder.symbol, 100.28, 100.3, 100.2)
    const graceOrder: XenonPlannedEnterOrder = {
      ...longOrder,
      bracketMicros: planXenonProtectiveBracket({
        symbol: longOrder.symbol,
        side: 'LONG',
        refPriceMicros: 100_000_000n,
        stopBps: longOrder.bracketMicros.stopDistanceBps,
        stopLimitSlippageBps: 20,
        entryLimitSlippageBps: v59MarketableTightTradeAnchoredEntryPolicy.maximumEntryLimitOffsetBps,
      })!,
    }
    const graceOpts = {
      ...baseOpts,
      minute: 2,
      originatingMinute: 1,
      originatingBarCloseMicros: 100_000_000n,
    }
    expect(
      Result.getOrThrow(fundXenonEntry(graceObs, graceOrder, plentyOfShares, { ...graceOpts, featureFlags: offFlags })),
    ).not.toBeNull()
    expect(
      Result.getOrThrow(fundXenonEntry(graceObs, graceOrder, plentyOfShares, { ...graceOpts, featureFlags: onFlags })),
    ).toBeNull()

    // Newer main #17803 stale-trade LONG tight-fresh-quote fallback still admits with flag ON, while SHORT fails closed.
    const observedAtMs = Date.parse(v59.snapshot.manifest.observedAt)
    const stale33s = new Date(observedAtMs - 33_100).toISOString()
    const staleLongObs = {
      ...longTightObs,
      snapshot: {
        ...longTightObs.snapshot,
        trades: longTightObs.snapshot.trades.map((trade) =>
          trade.symbol === longOrder.symbol ? { ...trade, eventAt: stale33s, ingestedAt: stale33s } : trade,
        ),
      },
    }
    const staleShortObs = {
      ...shortTightObs,
      snapshot: {
        ...shortTightObs.snapshot,
        trades: shortTightObs.snapshot.trades.map((trade) =>
          trade.symbol === shortOrder.symbol ? { ...trade, eventAt: stale33s, ingestedAt: stale33s } : trade,
        ),
      },
    }
    expect(
      Result.getOrThrow(
        fundXenonEntry(staleLongObs, longOrder, plentyOfShares, { ...baseOpts, featureFlags: onFlags }),
      ),
    ).not.toBeNull()
    expect(
      Result.getOrThrow(
        fundXenonEntry(staleShortObs, shortOrder, plentyOfShares, { ...baseOpts, featureFlags: onFlags }),
      ),
    ).toBeNull()

    // Post-stop cooldown still rejects with flag ON.
    const cooledPortfolio = Result.getOrThrow(
      decodeJevPortfolio({
        ...v59.portfolio,
        sessionStoppedSides: [{ symbol: longOrder.symbol, side: 'LONG', stoppedAt: v59.snapshot.manifest.observedAt }],
      }),
    )
    expect(
      Result.getOrThrow(
        fundXenonEntry({ ...longTightObs, portfolio: cooledPortfolio }, longOrder, plentyOfShares, {
          ...baseOpts,
          featureFlags: onFlags,
        }),
      ),
    ).toBeNull()

    // Non-v59 (v58 protocol and v58_legacy parity mode) stay unaffected even when flag ON.
    const v58 = fixtureFunding(true, 1, 1_000)
    const v58Long = Result.getOrThrow(xenonEntryOrders(v58.signalObservation)).find((o) => o.side === 'LONG')!
    const v58Tight = {
      ...v58.fundingObservation,
      snapshot: {
        ...v58.snapshot,
        latestQuotes: {
          ...v58.snapshot.latestQuotes,
          [v58Long.symbol]: { ...v58.snapshot.latestQuotes[v58Long.symbol]!, bidPrice: 100.18, askPrice: 100.2 },
        },
        trades: v58.snapshot.trades.map((trade) =>
          trade.symbol === v58Long.symbol ? { ...trade, price: 100.19 } : trade,
        ),
      },
    }
    expect(
      Result.getOrThrow(fundXenonEntry(v58Tight, v58Long, plentyOfShares, { ...baseOpts, featureFlags: onFlags })),
    ).toEqual(
      Result.getOrThrow(fundXenonEntry(v58Tight, v58Long, plentyOfShares, { ...baseOpts, featureFlags: offFlags })),
    )
    expect(
      Result.getOrThrow(
        fundXenonEntry(longTightObs, longOrder, plentyOfShares, {
          executionParityMode: 'v58_legacy',
          featureFlags: onFlags,
        }),
      ),
    ).toEqual(
      Result.getOrThrow(
        fundXenonEntry(longTightObs, longOrder, plentyOfShares, {
          executionParityMode: 'v58_legacy',
          featureFlags: offFlags,
        }),
      ),
    )
  })

  test('xenonTightQuoteUnclampedEntry propagates through fundV59Order and decideJevEntry -> compileJevEntry -> deriveExecutionIntentPricing', async () => {
    const v59 = makeV59Fixture({ minute: 1, shortAllowed: false })
    const contexts = Result.getOrThrow(xenonEntryOrdersWithFeatures(v59.owned.verified, { graceMinutes: 2 }))
    const longCtx = contexts.find((ctx) => ctx.order.side === 'LONG')!
    const sym = longCtx.order.symbol
    const tightObsSnapshot = {
      ...v59.snapshot,
      latestQuotes: {
        ...v59.snapshot.latestQuotes,
        [sym]: { ...v59.snapshot.latestQuotes[sym]!, bidPrice: 100.18, askPrice: 100.2, bidSize: 500, askSize: 500 },
      },
      trades: v59.snapshot.trades.map((trade) => (trade.symbol === sym ? { ...trade, price: 100.19 } : trade)),
    }
    const tightFundingObs = {
      protocol: v59.protocol,
      snapshot: tightObsSnapshot,
      portfolio: v59.portfolio,
      ...(v59.observation.payload.equityShortEligibility === undefined
        ? {}
        : { equityShortEligibility: v59.observation.payload.equityShortEligibility }),
    }
    const capacity = entryCapacity({ protocol: v59.protocol, portfolio: v59.portfolio })!
    const offFlags = makeFlags({ xenonTightQuoteUnclampedEntry: false })
    const onFlags = makeFlags({ xenonTightQuoteUnclampedEntry: true })

    // Direct fundV59Order check proves explicit base policy does NOT shadow the feature flag.
    const directOff = Result.getOrThrow(
      fundV59Order(tightFundingObs, capacity, longCtx.order, longCtx, { featureFlags: offFlags }),
    )!
    const directOn = Result.getOrThrow(
      fundV59Order(tightFundingObs, capacity, longCtx.order, longCtx, { featureFlags: onFlags }),
    )!
    expect(directOff.tradeAnchoredEntryDecision?.clampedToDisplayedQuote).toBe(true)
    expect(entryLimitOf(directOff)).toBe('100200000')
    expect(directOn.tradeAnchoredEntryDecision?.clampedToDisplayedQuote).toBe(false)
    expect(entryLimitOf(directOn)).toBe('100300000')

    // Full decideJevEntry -> compileJevEntry -> deriveExecutionIntentPricing pipeline on +6bp tight drift
    // using the long-only P2_MID basket (minute 180) so selection has no short-hedge dependency.
    const p2Base = makeV59Fixture({ minute: 180, shortAllowed: false })
    const p2LongCtx = Result.getOrThrow(xenonEntryOrdersWithFeatures(p2Base.owned.verified, { graceMinutes: 2 })).find(
      (ctx) => ctx.order.side === 'LONG',
    )!
    const p2LongSym = p2LongCtx.order.symbol
    const tightFixture = makeV59Fixture({
      minute: 180,
      shortAllowed: false,
      quoteOverrides: { [p2LongSym]: { bidPrice: 100.18, askPrice: 100.2, bidSize: 500, askSize: 500 } },
      tradePriceOverrides: { [p2LongSym]: 100.19 },
    })
    const batch = await runV59Batch(tightFixture)
    const targetOff = Result.getOrThrow(
      decideJevEntry(
        {
          observation: tightFixture.observation.payload,
          batchPlan: batch.plan,
          batchResult: batch.batchResult,
          decidedAt: batch.decidedAt,
        },
        { featureFlags: offFlags },
      ),
    )
    const targetOn = Result.getOrThrow(
      decideJevEntry(
        {
          observation: tightFixture.observation.payload,
          batchPlan: batch.plan,
          batchResult: batch.batchResult,
          decidedAt: batch.decidedAt,
        },
        { featureFlags: onFlags },
      ),
    )
    expect(targetOff.selectedSymbols.length).toBeGreaterThan(0)
    expect(targetOn.selectedSymbols).toEqual(targetOff.selectedSymbols)
    const selectedSym = targetOff.selectedSymbols[0]!
    expect(selectedSym).toBe(p2LongSym)
    const planOff = targetOff.exitPolicy.plans[selectedSym]!
    const planOn = targetOn.exitPolicy.plans[selectedSym]!
    expect(isShortExitPlan(planOff)).toBe(false)
    expect(isShortExitPlan(planOn)).toBe(false)
    const maxEntryOff = (planOff.levels as { readonly maximumEntryPriceMicros: string }).maximumEntryPriceMicros
    const maxEntryOn = (planOn.levels as { readonly maximumEntryPriceMicros: string }).maximumEntryPriceMicros
    expect(maxEntryOff).toBe('100200000')
    expect(maxEntryOn).toBe('100300000')

    // +6bp tight drift: obs ask 100.20 -> pricing ask 100.26.
    const driftedPricing = {
      ...tightFixture.snapshot,
      latestQuotes: {
        ...tightFixture.snapshot.latestQuotes,
        [selectedSym]: { ...tightFixture.snapshot.latestQuotes[selectedSym]!, bidPrice: 100.24, askPrice: 100.26 },
      },
      trades: tightFixture.snapshot.trades.map((trade) =>
        trade.symbol === selectedSym ? { ...trade, price: 100.25 } : trade,
      ),
    }
    const compiledOff = Result.getOrThrow(
      compileJevEntry(targetOff, tightFixture.snapshot, driftedPricing, { featureFlags: offFlags }),
    )
    const compiledOn = Result.getOrThrow(
      compileJevEntry(targetOn, tightFixture.snapshot, driftedPricing, { featureFlags: onFlags }),
    )
    const pricingOff = Result.getOrThrow(
      deriveExecutionIntentPricing({
        symbol: selectedSym,
        side: OrderSide.Buy,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: BigInt(compiledOff.maximumBuyQuantityAtoms[selectedSym]!),
        referencePriceMicros: BigInt(compiledOff.askPriceMicros[selectedSym]!),
        limitSlippageBps: 10n,
        maximumBuyPriceMicros: BigInt(maxEntryOff),
      }),
    )
    const pricingOn = Result.getOrThrow(
      deriveExecutionIntentPricing({
        symbol: selectedSym,
        side: OrderSide.Buy,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: BigInt(compiledOn.maximumBuyQuantityAtoms[selectedSym]!),
        referencePriceMicros: BigInt(compiledOn.askPriceMicros[selectedSym]!),
        limitSlippageBps: 10n,
        maximumBuyPriceMicros: BigInt(maxEntryOn),
      }),
    )
    expect(pricingOff.expectedExecutionPriceMicros).toBe(100_200_000n)
    expect(pricingOn.expectedExecutionPriceMicros).toBe(100_300_000n)

    // Combined ON flags admit +6bp tight drift cleanly while still rejecting +12bp chase.
    const bothOn = makeFlags({ xenonTightQuoteUnclampedEntry: true, jevEntryEvidenceDriftGuard: true })
    expect(
      Result.isSuccess(compileJevEntry(targetOn, tightFixture.snapshot, driftedPricing, { featureFlags: bothOn })),
    ).toBe(true)
    const chasePricing = {
      ...tightFixture.snapshot,
      latestQuotes: {
        ...tightFixture.snapshot.latestQuotes,
        [selectedSym]: { ...tightFixture.snapshot.latestQuotes[selectedSym]!, bidPrice: 100.3, askPrice: 100.32 },
      },
    }
    expect(
      Result.isFailure(compileJevEntry(targetOn, tightFixture.snapshot, chasePricing, { featureFlags: bothOn })),
    ).toBe(true)
  })

  test('jevEntryEvidenceDriftGuard validates final quotes on v59 PAPER without touching non-Xenon/LIVE protocols', async () => {
    const offFlags = makeFlags({ jevEntryEvidenceDriftGuard: false })
    const onFlags = makeFlags({ jevEntryEvidenceDriftGuard: true })

    // P2_MID (minute 180)
    const p2Fixture = makeV59Fixture({ minute: 180, shortAllowed: false })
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

    // 1. P2_MID post-observation tight-quote reversal (-11.2bp): OFF admits, ON rejects.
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
    expect(Result.isSuccess(compileJevEntry(p2Target, p2Obs, p2Reversed, { featureFlags: offFlags }))).toBe(true)
    const revOn = compileJevEntry(p2Target, p2Obs, p2Reversed, { featureFlags: onFlags })
    expect(Result.isFailure(revOn)).toBe(true)
    if (Result.isFailure(revOn)) {
      expect(revOn.failure).toBeInstanceOf(JevAwaitingEvidence)
      if (revOn.failure instanceof JevAwaitingEvidence) {
        expect(revOn.failure.message).toContain('POST_OBSERVATION_REVERSAL')
        expect(revOn.failure.message).toContain('Jev post-observation thesis reversal')
        expect(revOn.failure.readiness).toBe(DecisionReadinessReason.NoEligibleCandidate)
      }
    }

    // 2. P2_MID delayed-observation signal-bar reversal (0bp obs->pricing, -12bp below bar close): OFF admits, ON rejects.
    const p2Delayed = {
      ...p2Fixture.snapshot,
      latestQuotes: {
        ...p2Fixture.snapshot.latestQuotes,
        [p2Sym]: { ...p2BaseQuote, bidPrice: 100.07, askPrice: 100.09 },
      },
      trades: p2Fixture.snapshot.trades.map((trade) => (trade.symbol === p2Sym ? { ...trade, price: 100.08 } : trade)),
    }
    expect(Result.isSuccess(compileJevEntry(p2Target, p2Delayed, p2Delayed, { featureFlags: offFlags }))).toBe(true)
    const barRevOn = compileJevEntry(p2Target, p2Delayed, p2Delayed, { featureFlags: onFlags })
    expect(Result.isFailure(barRevOn)).toBe(true)
    if (Result.isFailure(barRevOn)) {
      expect(barRevOn.failure).toBeInstanceOf(JevAwaitingEvidence)
      if (barRevOn.failure instanceof JevAwaitingEvidence) {
        expect(barRevOn.failure.message).toContain('SIGNAL_BAR_REVERSAL')
      }
    }

    // 3. P2_MID grace-window signal-bar reversal (minute 181 vs origin 180): OFF admits, ON rejects.
    const p2Grace = makeV59Fixture({ minute: 181, shortAllowed: false })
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
    expect(Result.isSuccess(compileJevEntry(p2GraceTarget, p2GraceSnap, p2GraceSnap, { featureFlags: offFlags }))).toBe(
      true,
    )
    const graceRevOn = compileJevEntry(p2GraceTarget, p2GraceSnap, p2GraceSnap, { featureFlags: onFlags })
    expect(Result.isFailure(graceRevOn)).toBe(true)
    if (Result.isFailure(graceRevOn)) {
      expect(graceRevOn.failure).toBeInstanceOf(JevAwaitingEvidence)
      if (graceRevOn.failure instanceof JevAwaitingEvidence) {
        expect(graceRevOn.failure.message).toContain('SIGNAL_BAR_REVERSAL')
      }
    }

    // 4. Wide-spread trade-anchored chase (+12bp): OFF admits, ON rejects.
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
    expect(Result.isSuccess(compileJevEntry(p2Target, wideObs, wideChase, { featureFlags: offFlags }))).toBe(true)
    const wideChaseOn = compileJevEntry(p2Target, wideObs, wideChase, { featureFlags: onFlags })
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
    expect(Result.isSuccess(compileJevEntry(p2Target, wideObs, wideSmall, { featureFlags: offFlags }))).toBe(true)
    expect(Result.isSuccess(compileJevEntry(p2Target, wideObs, wideSmall, { featureFlags: onFlags }))).toBe(true)

    // 6. Opening sleeve (minute 1) pullback (-15bp): BOTH admit.
    const openFixture = makeV59Fixture({ minute: 1, shortAllowed: true, barVolume: 5_000 })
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
    expect(Result.isSuccess(compileJevEntry(openTarget, openObs, openPullback, { featureFlags: offFlags }))).toBe(true)
    expect(Result.isSuccess(compileJevEntry(openTarget, openObs, openPullback, { featureFlags: onFlags }))).toBe(true)

    // 7. Monotonic preservation of baseline rejections with flag ON.
    const tightChase = {
      ...p2Obs,
      latestQuotes: { ...p2Obs.latestQuotes, [p2Sym]: { ...p2BaseQuote, bidPrice: 100.31, askPrice: 100.33 } },
    }
    expect(Result.isFailure(compileJevEntry(p2Target, p2Obs, tightChase, { featureFlags: onFlags }))).toBe(true)
    const stopPrice = Number(p2Target.exitPolicy.plans[p2Sym]!.levels.stopPriceMicros) / 1_000_000
    const stopCrossed = {
      ...p2Obs,
      latestQuotes: {
        ...p2Obs.latestQuotes,
        [p2Sym]: { ...p2BaseQuote, bidPrice: stopPrice - 0.02, askPrice: stopPrice },
      },
    }
    expect(Result.isFailure(compileJevEntry(p2Target, p2Obs, stopCrossed, { featureFlags: onFlags }))).toBe(true)
    const missingTrade = { ...wideObs, trades: wideObs.trades.filter((trade) => trade.symbol !== p2Sym) }
    expect(Result.isFailure(compileJevEntry(p2Target, missingTrade, missingTrade, { featureFlags: onFlags }))).toBe(
      true,
    )

    // 8. Combined ON: tight-quote unclamped target + drift guard rejects P2 reversal.
    const bothOn = makeFlags({ xenonTightQuoteUnclampedEntry: true, jevEntryEvidenceDriftGuard: true })
    const p2TargetUnclamped = Result.getOrThrow(
      decideJevEntry(
        {
          observation: p2Fixture.observation.payload,
          batchPlan: p2Batch.plan,
          batchResult: p2Batch.batchResult,
          decidedAt: p2Batch.decidedAt,
        },
        { featureFlags: bothOn },
      ),
    )
    expect(Result.isFailure(compileJevEntry(p2TargetUnclamped, p2Obs, p2Reversed, { featureFlags: bothOn }))).toBe(true)

    // 9. Scope guard: non-Xenon / LIVE-capable v50 target with -12bp drop admits BOTH OFF and ON.
    const v50 = makeV50Target(99.88, 99.9)
    expect(
      Result.isSuccess(compileJevEntry(v50.decision, v50.fixture.snapshot, v50.pricing, { featureFlags: offFlags })),
    ).toBe(true)
    expect(
      Result.isSuccess(compileJevEntry(v50.decision, v50.fixture.snapshot, v50.pricing, { featureFlags: onFlags })),
    ).toBe(true)
  })

  test('xenonTripleRisk (#17815) composes with xenonTightQuoteUnclampedEntry and preserves mismatch rejection', async () => {
    const p2Base = makeV59Fixture({ minute: 180, shortAllowed: false })
    const p2LongCtx = Result.getOrThrow(xenonEntryOrdersWithFeatures(p2Base.owned.verified, { graceMinutes: 2 })).find(
      (ctx) => ctx.order.side === 'LONG',
    )!
    const p2LongSym = p2LongCtx.order.symbol
    const tightFixture = makeV59Fixture({
      minute: 180,
      shortAllowed: false,
      quoteOverrides: { [p2LongSym]: { bidPrice: 100.18, askPrice: 100.2, bidSize: 500, askSize: 500 } },
      tradePriceOverrides: { [p2LongSym]: 100.19 },
    })
    const batch = await runV59Batch(tightFixture)
    const tripleAndUnclamped = makeFlags({ xenonTripleRisk: true, xenonTightQuoteUnclampedEntry: true })
    const tripleOnly = makeFlags({ xenonTripleRisk: true, xenonTightQuoteUnclampedEntry: false })
    const offFlags = makeFlags({ xenonTripleRisk: false, xenonTightQuoteUnclampedEntry: false })

    // Direct fundXenonEntry preserves unclamped '100300000' ceiling alongside xenonTripleRisk: true.
    const fundingObs = {
      protocol: tightFixture.protocol,
      snapshot: tightFixture.snapshot,
      portfolio: tightFixture.portfolio,
      ...(tightFixture.observation.payload.equityShortEligibility === undefined
        ? {}
        : { equityShortEligibility: tightFixture.observation.payload.equityShortEligibility }),
    }
    const funded = Result.getOrThrow(
      fundXenonEntry(fundingObs, p2LongCtx.order, plentyOfShares, {
        executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
        featureFlags: tripleAndUnclamped,
      }),
    )!
    expect(entryLimitOf(funded)).toBe('100300000')
    expect(funded.tradeAnchoredEntryDecision?.clampedToDisplayedQuote).toBe(false)

    // decideJevEntry -> compileJevEntry composes cleanly when xenonTripleRisk matches.
    const targetTripleOn = Result.getOrThrow(
      decideJevEntry(
        {
          observation: tightFixture.observation.payload,
          batchPlan: batch.plan,
          batchResult: batch.batchResult,
          decidedAt: batch.decidedAt,
        },
        { featureFlags: tripleAndUnclamped },
      ),
    )
    expect(targetTripleOn.selectedSymbols).toContain(p2LongSym)
    expect(targetTripleOn.featureFlags?.xenonTripleRisk).toBe(true)
    const triplePlan = targetTripleOn.exitPolicy.plans[p2LongSym]!
    expect((triplePlan.levels as { readonly maximumEntryPriceMicros: string }).maximumEntryPriceMicros).toBe(
      '100300000',
    )
    expect(
      Result.isSuccess(
        compileJevEntry(targetTripleOn, tightFixture.snapshot, tightFixture.snapshot, {
          featureFlags: tripleAndUnclamped,
        }),
      ),
    ).toBe(true)
    // Flipping either xenonTripleRisk or xenonTightQuoteUnclampedEntry vs committed decision fails closed.
    const unclampedMismatch = compileJevEntry(targetTripleOn, tightFixture.snapshot, tightFixture.snapshot, {
      featureFlags: tripleOnly,
    })
    expect(Result.isFailure(unclampedMismatch)).toBe(true)
    if (Result.isFailure(unclampedMismatch)) {
      expect(unclampedMismatch.failure).toMatchObject({
        message: 'Jev entry feature flag state differs from the committed decision',
      })
    }

    const mismatch = compileJevEntry(targetTripleOn, tightFixture.snapshot, tightFixture.snapshot, {
      featureFlags: offFlags,
    })
    expect(Result.isFailure(mismatch)).toBe(true)
    if (Result.isFailure(mismatch)) {
      expect(mismatch.failure).toMatchObject({
        message: 'Jev entry feature flag state differs from the committed decision',
      })
    }
  })
})
