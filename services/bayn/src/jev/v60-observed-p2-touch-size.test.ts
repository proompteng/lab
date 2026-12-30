import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { RiskOutcome } from '../execution/contracts'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { regularEquitySessions } from '../market-hours'
import { quantityScale } from '../quantity'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { strictParseOptions } from '../schemas'
import { decodeRegisteredJevExecutionDecisionDocument } from '../shadow-decision-contract'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { JevBatchPlanVersion } from './batch'
import {
  decideJevEntry,
  JevEntryTargetSchema,
  prepareJevDecisionEvidence,
  withVerifiedJevTargetCapture,
} from './decision'
import { entryCapacity } from './entry-capacity'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { decodeJevPortfolio, JevPurpose } from './portfolio'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document, jevBehaviorHash } from './protocol'
import { v60EquityPolicyHash } from './protocol-schema'
import { compileJevEntry, JevAwaitingEvidence, jevPricingQuery } from './runtime'
import { defaultShortLiquidityGatePolicyV2Hash } from './short-liquidity-gate'
import { prepareJevTradingSignalBatch, resolveXenonV59LiveSignalOptions } from './trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import type { V59XenonJevRequest } from './v59-xenon-jev-questions'
import { selectFundedXenonBasket } from './xenon-basket'
import { requestedCandidateSymbols } from './xenon-observed.test-support'
import {
  buildAndDecodeExecutionDoc,
  buildBatchResultForFixture,
  normalizedXenonHoldings,
  OBSERVED_OFF_FLAGS,
  OBSERVED_ON_FLAGS,
  OBSERVED_TRIPLE_RISK_FLAGS,
  PAPER_ACCOUNT_BP_MICROS,
  PAPER_ACCOUNT_EQUITY_MICROS,
  TRIPLE_RISK_FLAGS,
  type HeldPositionSpec,
} from './xenon-risk.test-support'
import { evaluateXenonPlanWithFullBasket, originatingXenonDecisionMinute } from './xenon-signals'
import type { BaynFeatureFlags } from '../feature-flags/catalog'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'

const HIGH_QUALITY = {
  catalyst: 0.96,
  excursion: 0.95,
  exhaustionChase: 0.03,
  adverseReversal: 0.03,
  brokenTape: 0.02,
  scoreProbs: { '0': 0.0, '1': 0.01, '2': 0.04, '3': 0.25, '4': 0.7 },
} as const

const BASE_QUALITY = {
  catalyst: 0.76,
  excursion: 0.75,
  exhaustionChase: 0.12,
  adverseReversal: 0.1,
  brokenTape: 0.08,
  scoreProbs: { '0': 0.02, '1': 0.04, '2': 0.22, '3': 0.56, '4': 0.16 },
} as const

const VETO_QUALITY = {
  ...HIGH_QUALITY,
  brokenTape: 0.95,
} as const

const pulseBps = (signs: string, step: number) => {
  const sign = step % 2 === 1 ? signs[Math.floor(step / 2)] : undefined
  return sign === '+' ? 5 : sign === '-' ? -5 : 0
}

const heldSpec = (
  symbol: string,
  shares: bigint,
  options?: {
    readonly short?: boolean
    readonly marketPriceMicros?: string
    readonly averageEntryPriceMicros?: string
    readonly stopPriceMicros?: string
    readonly stopLimitPriceMicros?: string
    readonly profitLimitPriceMicros?: string
  },
): HeldPositionSpec => {
  const short = options?.short === true
  const qty = (short ? -shares : shares) * quantityScale
  return {
    symbol,
    quantityAtoms: qty.toString(),
    marketPriceMicros: options?.marketPriceMicros ?? '100000000',
    ...(options?.averageEntryPriceMicros === undefined
      ? {}
      : { averageEntryPriceMicros: options.averageEntryPriceMicros }),
    stopPriceMicros: options?.stopPriceMicros ?? (short ? '104000000' : '96500000'),
    stopLimitPriceMicros: options?.stopLimitPriceMicros ?? (short ? '104200000' : '96200000'),
    profitLimitPriceMicros: options?.profitLimitPriceMicros ?? (short ? '85000000' : '115000000'),
  }
}

interface TouchFixtureOptions {
  readonly minute?: number
  readonly protocolDocument?: typeof candidateJevProtocolV60Document | typeof candidateJevProtocolV59Document
  readonly equityMicros?: string
  readonly cashMicros?: string
  readonly buyingPowerMicros?: string
  readonly shortAllowed?: boolean
  readonly priceFor?: (symbol: string) => number
  readonly retFor?: (symbol: string) => number
  readonly signsFor?: (symbol: string) => string | undefined
  readonly volumeFor?: (symbol: string) => number
  readonly bidSizeFor?: (symbol: string) => number
  readonly askSizeFor?: (symbol: string) => number
  readonly spreadHalfFor?: (symbol: string, close: number) => number
  readonly held?: readonly HeldPositionSpec[]
  readonly xenonFilledSymbols?: readonly string[]
}

const makeTouchFixture = (options: TouchFixtureOptions = {}) => {
  const minute = options.minute ?? 180
  const document = options.protocolDocument ?? candidateJevProtocolV60Document
  const origin = originatingXenonDecisionMinute(minute, 2, document) ?? minute
  const startMin = Math.max(0, origin - 30)
  const equityMicros = options.equityMicros ?? PAPER_ACCOUNT_EQUITY_MICROS
  const cashMicros = options.cashMicros ?? equityMicros
  const buyingPowerMicros = options.buyingPowerMicros ?? PAPER_ACCOUNT_BP_MICROS
  const shortAllowed = options.shortAllowed ?? true
  const priceFor = options.priceFor ?? (() => 100)
  const retFor = options.retFor ?? (() => 15)
  const volumeFor = options.volumeFor ?? (() => 50_000)
  const bidSizeFor = options.bidSizeFor ?? (() => 5_000)
  const askSizeFor = options.askSizeFor ?? (() => 5_000)
  const spreadHalfFor =
    options.spreadHalfFor ??
    ((symbol, close) => (symbol === 'IWM' ? 0.02 : Math.max(0.01, Number((close * 0.0001).toFixed(2)))))

  const { calendar, sessionDate } = streamingFixtureRequest()
  const open = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!.openAt
  const openMs = Date.parse(open)
  const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = basePortfolio.brokerState.account.accountId
  const { positions, orders, protectionGroups } = normalizedXenonHoldings(options.held ?? [], accountId, observedAt)

  const brokerStateBase = {
    ...basePortfolio.brokerState,
    account: {
      ...basePortfolio.brokerState.account,
      equityMicros,
      cashMicros,
      buyingPowerMicros,
      observedAt,
    },
    positions,
    positionsObservedAt: observedAt,
    orders,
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

  const closeAt = (symbol: string, barMinute: number): number => {
    const basePx = priceFor(symbol)
    const retBps = retFor(symbol)
    const span = Math.max(1, origin - startMin)
    const step = Math.min(span, Math.max(0, barMinute - startMin))
    const frac = step / span
    const base = basePx * (1 + (retBps * frac) / 10_000)
    const signs = options.signsFor?.(symbol)
    const pulse = signs === undefined || barMinute < startMin || barMinute > origin ? 0 : pulseBps(signs, step)
    return Number((base + (basePx * pulse) / 10_000).toFixed(4))
  }

  const rawBars = raw.bars.map((bar) => {
    const barMinute = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
    const close = closeAt(bar.symbol, barMinute)
    const openPx = Number((close * 0.9999).toFixed(4))
    const high = Number((Math.max(openPx, close) * 1.0005).toFixed(4))
    const low = Number((Math.min(openPx, close) * 0.9995).toFixed(4))
    return {
      ...bar,
      open: openPx,
      close,
      high,
      low,
      vwap: close,
      volume: volumeFor(bar.symbol),
    }
  })

  const rawQuotes = raw.quotes.map((quote) => {
    const close = closeAt(quote.symbol, minute)
    const half = spreadHalfFor(quote.symbol, close)
    return {
      ...quote,
      bidPrice: Number((close - half).toFixed(2)),
      askPrice: Number((close + half).toFixed(2)),
      bidSize: bidSizeFor(quote.symbol),
      askSize: askSizeFor(quote.symbol),
    }
  })

  const rawTrades = raw.trades.map((trade) => ({
    ...trade,
    price: closeAt(trade.symbol, minute),
  }))

  const { snapshot } = streamingFixtureFromRaw({ ...raw, bars: rawBars, quotes: rawQuotes, trades: rawTrades }, query)
  const { equityShortEligibility, xenonHistory } = v59SessionFixture(
    query.candidateSymbols,
    accountId,
    observedAt,
    openMs,
    shortAllowed,
    true,
  )

  const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))

  const makePricingSnapshot = (
    symbols: readonly string[],
    pricingAt: string,
    overrides?: {
      readonly quoteFor?: (
        symbol: string,
        base: StrategyMarketSnapshot['latestQuotes'][string],
      ) => {
        readonly bidPrice?: number
        readonly askPrice?: number
        readonly bidSize?: number
        readonly askSize?: number
      }
      readonly tradeEventAtOffsetMs?: number
    },
  ): StrategyMarketSnapshot => {
    const pricingQuery = Result.getOrThrow(
      jevPricingQuery(draft, protocol, calendar, pricingAt, symbols, IntradaySnapshotPurpose.EntryPricing),
    )
    const endMs = Date.parse(pricingQuery.rangeEndAt)
    const quotes = symbols.map((symbol) => {
      const base = snapshot.latestQuotes[symbol]!
      const eventAt = new Date(endMs).toISOString()
      const ov = overrides?.quoteFor?.(symbol, base)
      return {
        ...base,
        eventAt,
        ingestedAt: eventAt,
        bidPrice: ov?.bidPrice ?? base.bidPrice,
        askPrice: ov?.askPrice ?? base.askPrice,
        bidSize: ov?.bidSize ?? base.bidSize,
        askSize: ov?.askSize ?? base.askSize,
      }
    })
    const trades = symbols.flatMap((symbol) => {
      const trade = snapshot.trades.find((entry) => entry.symbol === symbol)!
      const px = closeAt(symbol, minute)
      const mk = (offset: number, relativeMs: number) => {
        const eventAt = new Date(endMs + relativeMs).toISOString()
        return { ...trade, sourceOffset: String(offset), eventAt, ingestedAt: eventAt, price: px }
      }
      const tradeOffset = overrides?.tradeEventAtOffsetMs ?? -2_000
      return [mk(1, tradeOffset), mk(2, 100)]
    })
    return streamingFixtureFromRaw({ ...raw, bars: [], quotes, trades }, pricingQuery).snapshot
  }

  const observation = Result.getOrThrow(
    makeJevObservation({
      protocol,
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      snapshot,
      portfolio,
      equityShortEligibility,
      xenonHistory,
      ...(options.xenonFilledSymbols === undefined ? {} : { xenonFilledSymbols: options.xenonFilledSymbols }),
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(observation.payload))
  return {
    minute,
    origin,
    observedAt,
    openMs,
    calendar,
    sessionDate,
    accountId,
    protocol,
    draft,
    snapshot,
    portfolio,
    observation,
    owned,
    protectionGroups,
    equityShortEligibility,
    xenonHistory,
    makePricingSnapshot,
  }
}

const prepareBatch = (fixture: ReturnType<typeof makeTouchFixture>, featureFlags: BaynFeatureFlags) => {
  const expiresAt = new Date(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs).toISOString()
  return Result.getOrThrow(
    prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, { featureFlags }),
  )
}

const executeToDoc = async (
  fixture: ReturnType<typeof makeTouchFixture>,
  featureFlags: BaynFeatureFlags,
  preferredSymbol: string,
  options?: {
    readonly pricingQuoteFor?: (
      symbol: string,
      base: StrategyMarketSnapshot['latestQuotes'][string],
    ) => { readonly bidPrice?: number; readonly askPrice?: number; readonly bidSize?: number; readonly askSize?: number }
  },
) => {
  const batch = await buildBatchResultForFixture(fixture, featureFlags, {
    responseFor: (sym, req: V59XenonJevRequest) =>
      makeV59Response(req, sym === preferredSymbol ? HIGH_QUALITY : BASE_QUALITY),
  })
  const evidence = Result.getOrThrow(prepareJevDecisionEvidence(batch.prepared, batch.batchResult, batch.decidedAt))
  const target = Result.getOrThrow(decideJevEntry(evidence, { featureFlags }))
  expect(target.selectedSymbols.length, JSON.stringify({ called: batch.calledSymbols, rej: target.entryPlanRejections })).toBeGreaterThan(0)
  const coldTarget = Result.getOrThrow(
    withVerifiedJevTargetCapture(() =>
      Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(JSON.parse(JSON.stringify(target))),
    ).result,
  )
  const pricing = fixture.makePricingSnapshot(
    coldTarget.selectedSymbols,
    coldTarget.decidedAt,
    options?.pricingQuoteFor === undefined ? undefined : { quoteFor: options.pricingQuoteFor },
  )
  const compiled = Result.getOrThrow(compileJevEntry(coldTarget, fixture.snapshot, pricing, { featureFlags }))
  const doc = await buildAndDecodeExecutionDoc(fixture, compiled)
  return { batch, target: coldTarget, pricing, compiled, doc }
}

const expectNoEligibleRejection = (result: ReturnType<typeof compileJevEntry>) => {
  expect(Result.isFailure(result)).toBe(true)
  if (Result.isFailure(result)) {
    expect(result.failure).toBeInstanceOf(JevAwaitingEvidence)
    if (result.failure instanceof JevAwaitingEvidence) {
      expect(result.failure.readiness).toBe(DecisionReadinessReason.NoEligibleCandidate)
    }
  }
}

const exactFundedSharesFromPlan = (
  fixture: ReturnType<typeof makeTouchFixture>,
  featureFlags: BaynFeatureFlags,
  symbol: string,
) => {
  const signalOpts = Result.getOrThrow(
    resolveXenonV59LiveSignalOptions(fixture.owned.verified, undefined, { featureFlags }),
  )
  const plan = Result.getOrThrow(evaluateXenonPlanWithFullBasket(fixture.owned.verified, signalOpts))
  const capacity = entryCapacity(fixture.owned.verified, { featureFlags })!
  const mockLookup = (sym: string) => {
    if (sym !== symbol) return undefined
    const batch = prepareBatch(fixture, featureFlags)
    const cand = batch.plan.candidates.find((c) => c.symbol === sym && c.status === 'REQUESTED')
    if (cand === undefined || cand.status !== 'REQUESTED') return undefined
    const v59Req = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(cand.request.request)).jevRequest as V59XenonJevRequest
    return {
      request: v59Req,
      rawResponse: makeV59Response(v59Req, HIGH_QUALITY),
    }
  }
  const selected = Result.getOrThrow(selectFundedXenonBasket(fixture.owned.verified, capacity, plan, mockLookup, { featureFlags }))
  const hit = selected.selected.find((s) => s.symbol === symbol)
  if (hit === undefined) return undefined
  return BigInt(hit.exitPlan.maximumQuantityAtoms) / quantityScale
}

describe('V60 observed P2 displayed executable touch size', () => {
  test('enforces exact share boundary at selection and submit for LONG/SHORT at 1x and 3x', async () => {
    const matrix = [
      { label: '1x LONG', flags: OBSERVED_ON_FLAGS, short: false, targetSym: 'NVDA' },
      { label: '1x SHORT', flags: OBSERVED_ON_FLAGS, short: true, targetSym: 'NVDA' },
      { label: '3x LONG', flags: OBSERVED_TRIPLE_RISK_FLAGS, short: false, targetSym: 'NVDA' },
      { label: '3x SHORT', flags: OBSERVED_TRIPLE_RISK_FLAGS, short: true, targetSym: 'NVDA' },
    ] as const

    for (const { flags, short, targetSym } of matrix) {
      const sign = short ? -1 : 1
      const baseFix = makeTouchFixture({
        shortAllowed: short,
        retFor: (s) => sign * (s === targetSym ? 120 : s === 'QQQ' ? 35 : 5),
        bidSizeFor: () => 5_000,
        askSizeFor: () => 5_000,
      })
      const baseline = await executeToDoc(baseFix, flags, targetSym)
      expect(baseline.target.selectedSymbols).toEqual([targetSym])
      const exactShares = Number(BigInt(baseline.doc.targetPlan.intentTargets[0]!.quantityAtoms) / quantityScale)
      expect(exactShares).toBeGreaterThan(0)

      // Displayed === exactFundedShares passes end-to-end including cold replay.
      const exactFix = makeTouchFixture({
        shortAllowed: short,
        retFor: (s) => sign * (s === targetSym ? 120 : s === 'QQQ' ? 35 : 5),
        bidSizeFor: (s) => (s === targetSym ? (short ? exactShares : 1) : 5_000),
        askSizeFor: (s) => (s === targetSym ? (short ? 1 : exactShares) : 5_000),
      })
      const exactRun = await executeToDoc(exactFix, flags, targetSym)
      expect(exactRun.batch.calledSymbols).toContain(targetSym)
      expect(exactRun.target.selectedSymbols).toEqual([targetSym])
      expect(Number(BigInt(exactRun.doc.targetPlan.intentTargets[0]!.quantityAtoms) / quantityScale)).toBe(exactShares)
      expect(exactRun.doc.dispatchable).toBe(true)
      expect(exactRun.doc.deltaRisk[0]?.evaluation.decision.outcome).toBe(RiskOutcome.Approved)
      expect(
        Result.isSuccess(
          decodeRegisteredJevExecutionDecisionDocument(JSON.parse(JSON.stringify(exactRun.doc)), exactFix.protocol),
        ),
      ).toBe(true)

      // Displayed === exactShares - 1, exactShares - 0.1, and wrong-side-only are excluded pre-Jev.
      for (const badSize of [exactShares - 1, exactShares - 0.1, 1]) {
        const thinFix = makeTouchFixture({
          shortAllowed: short,
          retFor: (s) => sign * (s === targetSym ? 120 : s === 'QQQ' ? 35 : 5),
          bidSizeFor: (s) => (s === targetSym ? (short ? badSize : 5_000) : 5_000),
          askSizeFor: (s) => (s === targetSym ? (short ? 5_000 : badSize) : 5_000),
        })
        const thinBatch = prepareBatch(thinFix, flags)
        expect(requestedCandidateSymbols(thinBatch.plan)).not.toContain(targetSym)
      }

      // Quote shrinking at EntryPricing submit below exactShares fails closed (exactShares - 1 and exactShares - 0.1).
      for (const shrunk of [exactShares - 1, exactShares - 0.1]) {
        const shrunkPricing = exactFix.makePricingSnapshot([targetSym], exactRun.target.decidedAt, {
          quoteFor: () =>
            short ? { bidSize: shrunk, askSize: 5_000 } : { bidSize: 5_000, askSize: shrunk },
        })
        expectNoEligibleRejection(compileJevEntry(exactRun.target, exactFix.snapshot, shrunkPricing, { featureFlags: flags }))
      }
    }
  })

  test('does not clip sparse COHR SHORT at selection or submit', async () => {
    // At selection: COHR bidSize=100 (< intended shares) must be excluded, NOT clipped to 100.
    const thinCohr = makeTouchFixture({
      shortAllowed: true,
      retFor: (s) => -(s === 'COHR' ? 120 : s === 'QQQ' ? 35 : 5),
      bidSizeFor: (s) => (s === 'COHR' ? 100 : 5_000),
      askSizeFor: () => 5_000,
    })
    const thinBatch = prepareBatch(thinCohr, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(requestedCandidateSymbols(thinBatch.plan)).not.toContain('COHR')

    // At submit: COHR passes selection with bidSize=5_000; shrinks to 93% (>=90% legacy gate) at EntryPricing.
    // Must reject instead of clipping maximumSellQuantityAtoms down to the shrunk bid size.
    const thickCohr = makeTouchFixture({
      shortAllowed: true,
      retFor: (s) => -(s === 'COHR' ? 120 : s === 'QQQ' ? 35 : 5),
      bidSizeFor: () => 5_000,
      askSizeFor: () => 5_000,
    })
    const run = await executeToDoc(thickCohr, OBSERVED_TRIPLE_RISK_FLAGS, 'COHR')
    const exactShares = Number(BigInt(run.doc.targetPlan.intentTargets[0]!.quantityAtoms) / quantityScale)
    const shrunkBid = Math.floor(exactShares * 0.93)
    expect(shrunkBid).toBeLessThan(exactShares)
    expect(shrunkBid * 10_000).toBeGreaterThanOrEqual(exactShares * 9_000)
    const shrunkPricing = thickCohr.makePricingSnapshot(['COHR'], run.target.decidedAt, {
      quoteFor: () => ({ bidSize: shrunkBid, askSize: 5_000 }),
    })
    expectNoEligibleRejection(
      compileJevEntry(run.target, thickCohr.snapshot, shrunkPricing, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS }),
    )
  })

  test('does not clip multi-leg basket scalePpb to a thin leg and picks already-approved thick leader', async () => {
    // Tight 3x LONG where [NVDA, MSFT] together scale down below single-leg shares,
    // while MSFT has askSize smaller than its true unclipped aggregate-funded shares in [NVDA, MSFT].
    const thickFix = makeTouchFixture({
      shortAllowed: false,
      buyingPowerMicros: '150000000000', // $150k BP for 2 core legs
      retFor: (s) => (s === 'NVDA' ? 130 : s === 'MSFT' ? 120 : s === 'QQQ' ? 35 : 5),
      bidSizeFor: () => 5_000,
      askSizeFor: () => 5_000,
    })
    const baseOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(thickFix.owned.verified, undefined, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS }),
    )
    const basePlan = Result.getOrThrow(evaluateXenonPlanWithFullBasket(thickFix.owned.verified, baseOpts))
    expect(basePlan.featureContexts.map((c) => c.order.symbol)).toContain('NVDA')
    expect(basePlan.featureContexts.map((c) => c.order.symbol)).toContain('MSFT')

    const baseCap = entryCapacity(thickFix.owned.verified, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS })!
    const nvdaOnlyShares = exactFundedSharesFromPlan(thickFix, OBSERVED_TRIPLE_RISK_FLAGS, 'NVDA')
    expect(nvdaOnlyShares).toBeDefined()

    // Now test selectFundedXenonBasket directly with a thin MSFT quote (askSize=200 < ~749 aggregate-funded shares)
    // using the thick plan to prove fundV60Basket refuses to clip MSFT and instead selects thick NVDA unclipped.
    const thinMsftObs = {
      ...thickFix.owned.verified,
      snapshot: {
        ...thickFix.owned.verified.snapshot,
        latestQuotes: {
          ...thickFix.owned.verified.snapshot.latestQuotes,
          MSFT: { ...thickFix.owned.verified.snapshot.latestQuotes['MSFT']!, askSize: 200 },
        },
      },
    }
    const batch = prepareBatch(thickFix, OBSERVED_TRIPLE_RISK_FLAGS)
    const selected = Result.getOrThrow(
      selectFundedXenonBasket(
        thinMsftObs,
        baseCap,
        basePlan,
        (sym) => {
          if (sym !== 'NVDA' && sym !== 'MSFT') return undefined
          const cand = batch.plan.candidates.find((c) => c.symbol === sym && c.status === 'REQUESTED')
          if (cand === undefined || cand.status !== 'REQUESTED') return undefined
          const v59Req = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(cand.request.request))
            .jevRequest as V59XenonJevRequest
          return {
            request: v59Req,
            rawResponse: makeV59Response(v59Req, HIGH_QUALITY),
          }
        },
        { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS },
      ),
    )
    expect(selected.selected.map((s) => s.symbol)).toEqual(['NVDA'])
    expect(BigInt(selected.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale).toBe(nvdaOnlyShares!)
  })

  test('checks final funded shares for volume-capped mega-cap SHORT and tight-BP 3-leg SHORT basket', async () => {
    // 1. AMD SHORT capped by 25% of barVolume=1_000 -> 250 shares.
    const amdAt250 = makeTouchFixture({
      shortAllowed: true,
      retFor: (s) => -(s === 'AMD' ? 120 : s === 'QQQ' ? 35 : 5),
      volumeFor: (s) => (s === 'AMD' ? 1_000 : 50_000),
      bidSizeFor: (s) => (s === 'AMD' ? 250 : 5_000),
      askSizeFor: () => 5_000,
    })
    const amdRun = await executeToDoc(amdAt250, OBSERVED_TRIPLE_RISK_FLAGS, 'AMD')
    expect(amdRun.batch.calledSymbols).toContain('AMD')
    expect(BigInt(amdRun.doc.targetPlan.intentTargets[0]!.quantityAtoms) / quantityScale).toBe(250n)

    const amdAt249 = makeTouchFixture({
      shortAllowed: true,
      retFor: (s) => -(s === 'AMD' ? 120 : s === 'QQQ' ? 35 : 5),
      volumeFor: (s) => (s === 'AMD' ? 1_000 : 50_000),
      bidSizeFor: (s) => (s === 'AMD' ? 249 : 5_000),
      askSizeFor: () => 5_000,
    })
    expect(requestedCandidateSymbols(prepareBatch(amdAt249, OBSERVED_TRIPLE_RISK_FLAGS).plan)).not.toContain('AMD')

    // 2. Tight-BP 3x SHORT 3-leg basket where 3-leg aggregate yields ~696 sh/core leg, while single-leg wants ~1,080 sh.
    // With AMD bidSize=800: retained pre-Jev; admitted at ~696 when all 3 legs are approved; rejected if peers vetoed.
    const tightShort = makeTouchFixture({
      shortAllowed: true,
      buyingPowerMicros: '260000000000', // $260k BP -> ~173k total short notional across 3 legs (~700 sh/core)
      retFor: (s) => -(s === 'AMD' ? 130 : s === 'MSFT' ? 120 : s === 'QQQ' ? 35 : 5),
      signsFor: (s) =>
        s === 'AMD' ? '++++++++' : s === 'MSFT' ? '+-+-+-+-' : s === 'QQQ' ? '++--++--' : undefined,
      bidSizeFor: (s) => (s === 'AMD' ? 800 : 5_000),
      askSizeFor: () => 5_000,
    })
    const tightBatch = prepareBatch(tightShort, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(requestedCandidateSymbols(tightBatch.plan)).toEqual(['AMD', 'MSFT', 'QQQ'])

    const allApproved = await executeToDoc(tightShort, OBSERVED_TRIPLE_RISK_FLAGS, 'AMD')
    expect(allApproved.target.selectedSymbols).toEqual(['AMD'])
    const funded3LegShares = Number(BigInt(allApproved.doc.targetPlan.intentTargets[0]!.quantityAtoms) / quantityScale)
    expect(funded3LegShares).toBeGreaterThan(0)
    expect(funded3LegShares).toBeLessThanOrEqual(800)

    // If Jev vetoes MSFT and QQQ, AMD alone wants > 800 shares so it MUST be rejected post-Jev.
    const vetoOthers = await buildBatchResultForFixture(tightShort, OBSERVED_TRIPLE_RISK_FLAGS, {
      responseFor: (sym, req: V59XenonJevRequest) =>
        makeV59Response(req, sym === 'AMD' ? HIGH_QUALITY : VETO_QUALITY),
    })
    const vetoEvidence = Result.getOrThrow(
      prepareJevDecisionEvidence(vetoOthers.prepared, vetoOthers.batchResult, vetoOthers.decidedAt),
    )
    const vetoTarget = Result.getOrThrow(decideJevEntry(vetoEvidence, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS }))
    expect(vetoTarget.selectedSymbols).toEqual([])
  })

  test('removes thin leader without size inflation, without weaker backfill, preserves P3 independence and held fills', async () => {
    // 1. Thick baseline notions vs thin NVDA: MSFT & QQQ retain EXACT original notionalMicros; AMD not backfilled.
    const thickBase = makeTouchFixture({
      shortAllowed: false,
      retFor: (s) => (s === 'NVDA' ? 140 : s === 'MSFT' ? 130 : s === 'AMD' ? 100 : s === 'QQQ' ? 35 : 5),
      bidSizeFor: () => 5_000,
      askSizeFor: () => 5_000,
    })
    const thickOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(thickBase.owned.verified, undefined, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS }),
    )
    const thickPlan = Result.getOrThrow(evaluateXenonPlanWithFullBasket(thickBase.owned.verified, thickOpts))
    const thickNotional = new Map(thickPlan.featureContexts.map((c) => [c.order.symbol, c.order.notionalMicros]))
    expect(thickPlan.featureContexts.map((c) => c.order.symbol)).toEqual(['NVDA', 'MSFT', 'QQQ'])

    const thinLeader = makeTouchFixture({
      shortAllowed: false,
      retFor: (s) => (s === 'NVDA' ? 140 : s === 'MSFT' ? 130 : s === 'AMD' ? 100 : s === 'QQQ' ? 35 : 5),
      bidSizeFor: () => 5_000,
      askSizeFor: (s) => (s === 'NVDA' ? 750 : 5_000),
    })
    const thinOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(thinLeader.owned.verified, undefined, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS }),
    )
    const thinPlan = Result.getOrThrow(evaluateXenonPlanWithFullBasket(thinLeader.owned.verified, thinOpts))
    expect(thinPlan.featureContexts.map((c) => c.order.symbol)).toEqual(['MSFT', 'QQQ'])
    for (const ctx of thinPlan.featureContexts) {
      expect(ctx.order.notionalMicros).toBe(thickNotional.get(ctx.order.symbol)!)
    }

    // 2. P3 peer independence: NVDA crowded with MSFT, AVGO independent & thick -> ['AVGO', 'MSFT', 'QQQ'].
    const p3Thick = makeTouchFixture({
      minute: 60,
      shortAllowed: false,
      retFor: (s) => (s === 'NVDA' ? 140 : s === 'AVGO' ? 110 : s === 'MSFT' ? 130 : s === 'QQQ' ? 45 : 5),
      signsFor: (s) =>
        s === 'NVDA'
          ? '++++++++'
          : s === 'AVGO'
            ? '+-+-+-+-'
            : s === 'MSFT'
              ? '+++++++-'
              : s === 'QQQ'
                ? '++--++--'
                : undefined,
    })
    expect(requestedCandidateSymbols(prepareBatch(p3Thick, OBSERVED_TRIPLE_RISK_FLAGS).plan)).toEqual([
      'AVGO',
      'MSFT',
      'QQQ',
    ])

    // When independent AVGO fails touch size, it is dropped without reallocating to crowded/unapproved NVDA.
    const p3ThinAvgo = makeTouchFixture({
      minute: 60,
      shortAllowed: false,
      retFor: (s) => (s === 'NVDA' ? 140 : s === 'AVGO' ? 110 : s === 'MSFT' ? 130 : s === 'QQQ' ? 45 : 5),
      signsFor: (s) =>
        s === 'NVDA'
          ? '++++++++'
          : s === 'AVGO'
            ? '+-+-+-+-'
            : s === 'MSFT'
              ? '+++++++-'
              : s === 'QQQ'
                ? '++--++--'
                : undefined,
      askSizeFor: (s) => (s === 'AVGO' ? 750 : 5_000),
    })
    expect(requestedCandidateSymbols(prepareBatch(p3ThinAvgo, OBSERVED_TRIPLE_RISK_FLAGS).plan)).toEqual(['MSFT', 'QQQ'])

    // 3. Held fill with collapsed quote stays pinned in fullOriginatingOrders while pending peer funds cleanly.
    const heldCollapsed = makeTouchFixture({
      minute: 181,
      shortAllowed: false,
      held: [heldSpec('NVDA', 100n, { marketPriceMicros: '100000000', averageEntryPriceMicros: '100000000' })],
      xenonFilledSymbols: ['NVDA'],
      retFor: (s) => (s === 'NVDA' ? 140 : s === 'MSFT' ? 130 : s === 'QQQ' ? 35 : 5),
      signsFor: (s) =>
        s === 'NVDA' ? '++++++++' : s === 'MSFT' ? '+-+-+-+-' : s === 'QQQ' ? '++--++--' : undefined,
      askSizeFor: (s) => (s === 'NVDA' ? 10 : 5_000),
    })
    const heldOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(heldCollapsed.owned.verified, undefined, {
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
      }),
    )
    const heldPlan = Result.getOrThrow(evaluateXenonPlanWithFullBasket(heldCollapsed.owned.verified, heldOpts))
    expect(heldPlan.fullOriginatingOrders.map((o) => o.symbol)).toContain('NVDA')
    expect(heldPlan.featureContexts.map((c) => c.order.symbol)).toContain('MSFT')
    const heldRun = await executeToDoc(heldCollapsed, OBSERVED_TRIPLE_RISK_FLAGS, 'MSFT')
    expect(heldRun.target.selectedSymbols).toEqual(['MSFT'])
    expect(heldRun.doc.dispatchable).toBe(true)
    expect(
      Result.isSuccess(
        decodeRegisteredJevExecutionDecisionDocument(
          JSON.parse(JSON.stringify(heldRun.doc)),
          heldCollapsed.protocol,
        ),
      ),
    ).toBe(true)
  })

  test('preserves bound identities, V59, V60 observedRanking=false, and opening sleeves', () => {
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')
    expect(jevBehaviorHash).toBe('76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67')
    expect(defaultShortLiquidityGatePolicyV2Hash).toBeTruthy()

    // V59 & V60 observedRanking=false do not attach filterObservedP2OrdersByTouchSize.
    const v59Fix = makeTouchFixture({
      protocolDocument: candidateJevProtocolV59Document,
      shortAllowed: false,
      retFor: (s) => (s === 'NVDA' ? 140 : s === 'QQQ' ? 35 : 5),
      askSizeFor: () => 50,
    })
    const v59Opts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(v59Fix.owned.verified, undefined, { featureFlags: OBSERVED_ON_FLAGS }),
    )
    expect(v59Opts.filterObservedP2OrdersByTouchSize).toBeUndefined()

    const v60OffFix = makeTouchFixture({
      shortAllowed: false,
      retFor: (s) => (s === 'NVDA' ? 140 : s === 'QQQ' ? 35 : 5),
      askSizeFor: () => 50,
    })
    for (const flags of [OBSERVED_OFF_FLAGS, TRIPLE_RISK_FLAGS]) {
      const opts = Result.getOrThrow(
        resolveXenonV59LiveSignalOptions(v60OffFix.owned.verified, undefined, { featureFlags: flags }),
      )
      expect(opts.filterObservedP2OrdersByTouchSize).toBeUndefined()
    }

    // Opening sleeves (minute 1 F1 and minute 29 F3_W1B) do not attach filterObservedP2OrdersByTouchSize.
    for (const minute of [1, 29] as const) {
      const openFix = makeTouchFixture({
        minute,
        shortAllowed: false,
        retFor: (s) => (s === 'NVDA' ? 140 : s === 'QQQ' ? 35 : 5),
        askSizeFor: () => 50,
      })
      const openOpts = Result.getOrThrow(
        resolveXenonV59LiveSignalOptions(openFix.owned.verified, undefined, {
          featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
        }),
      )
      expect(openOpts.filterObservedP2OrdersByTouchSize).toBeUndefined()
    }
  })
})
