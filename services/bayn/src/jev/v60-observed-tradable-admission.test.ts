import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { OrderSide as BrokerOrderSide, OrderStatus as BrokerOrderStatus } from '../broker/alpaca/model'
import { OrderSide, RiskOutcome } from '../execution/contracts'
import { regularEquitySessions } from '../market-hours'
import { quantityScale } from '../quantity'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { normalizeSnapshot } from '../reconciliation/broker-normalization'
import { normalizationFixture } from '../reconciliation/broker-normalization.test-support'
import { strictParseOptions } from '../schemas'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { JevBatchPlanVersion, JevCandidatePlanStatus, JevEntryExclusion } from './batch'
import { JevContractError } from './contract'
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
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document } from './protocol'
import { compileJevEntry, jevPricingQuery } from './runtime'
import {
  prepareJevTradingSignalBatch,
  reproduceJevRequestFromObservation,
  reproduceJevTradingSignalBatchEvidence,
  resolveXenonV59LiveSignalOptions,
} from './trading-signals'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import {
  buildAndDecodeExecutionDoc,
  buildBatchResultForFixture,
  OBSERVED_OFF_FLAGS,
  OBSERVED_ON_FLAGS,
  OBSERVED_TRIPLE_RISK_FLAGS,
  PAPER_ACCOUNT_BP_MICROS,
  PAPER_ACCOUNT_EQUITY_MICROS,
} from './xenon-risk.test-support'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import { v52CandidateSymbols } from './v47-equity-policy'
import { selectObservedP2Candidates } from '../strategy/xenon-intraday-core/observed-ranking'
import type { XenonSymbolMeta } from '../strategy/xenon-intraday-core/signals'
import { defaultXenonFrozenRankingInputs, defaultXenonIntradayCorePolicy } from '../strategy/xenon-intraday-core/policy'
import {
  evaluateXenonPlanWithFullBasket,
  originatingXenonDecisionMinute,
  xenonEntryOrdersWithFeatures,
} from './xenon-signals'
import { requestedCandidateSymbols } from './xenon-observed.test-support'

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

interface HeldSpec {
  readonly symbol: string
  readonly quantityAtoms: string
  readonly marketPriceMicros: string
  readonly averageEntryPriceMicros?: string
  readonly stopPriceMicros: string
  readonly stopLimitPriceMicros: string
  readonly profitLimitPriceMicros: string
}

interface TradableFixtureOptions {
  readonly minute?: number
  readonly protocolDocument?: typeof candidateJevProtocolV60Document | typeof candidateJevProtocolV59Document
  readonly equityMicros?: string
  readonly cashMicros?: string
  readonly buyingPowerMicros?: string
  readonly shortAllowed?: boolean
  readonly priceFor?: (symbol: string) => number
  readonly retFor?: (symbol: string) => number
  readonly volumeFor?: (symbol: string) => number
  readonly bidSizeFor?: (symbol: string) => number
  readonly askSizeFor?: (symbol: string) => number
  readonly spreadHalfFor?: (symbol: string, close: number) => number
  readonly held?: readonly HeldSpec[]
  readonly xenonFilledSymbols?: readonly string[]
  readonly mutateShortEligibility?: (
    base: NonNullable<ReturnType<typeof v59SessionFixture>['equityShortEligibility']>,
  ) => NonNullable<ReturnType<typeof v59SessionFixture>['equityShortEligibility']>
}

const makeTradableFixture = (options: TradableFixtureOptions = {}) => {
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
    options.spreadHalfFor ?? ((_symbol, close) => Math.max(0.01, Number((close * 0.0001).toFixed(2))))
  const held = options.held ?? []

  const { calendar, sessionDate } = streamingFixtureRequest()
  const open = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!.openAt
  const openMs = Date.parse(open)
  const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = basePortfolio.brokerState.account.accountId

  const positions = held
    .map((p) => {
      const qty = BigInt(p.quantityAtoms)
      const price = BigInt(p.marketPriceMicros)
      const avgEntry = BigInt(p.averageEntryPriceMicros ?? p.marketPriceMicros)
      const mv = (qty * price) / quantityScale
      const costBasis = (qty * avgEntry) / quantityScale
      const unrealizedPnl = (qty * (price - avgEntry)) / quantityScale
      return {
        schemaVersion: 'bayn.position.v2' as const,
        accountId,
        symbol: p.symbol,
        quantityAtoms: p.quantityAtoms,
        averageEntryPriceMicros: avgEntry.toString(),
        costBasisMicros: costBasis.toString(),
        marketPriceMicros: p.marketPriceMicros,
        marketValueMicros: mv.toString(),
        unrealizedPnlMicros: unrealizedPnl.toString(),
        observedAt,
      }
    })
    .toSorted((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0))

  const normalizedHeld =
    held.length === 0
      ? undefined
      : (() => {
          const seed = normalizationFixture(held.length)
          const bindings = seed.bindings.map((binding, idx) => {
            const p = held[idx]!
            const qty = BigInt(p.quantityAtoms)
            const absQty = (qty < 0n ? -qty : qty).toString()
            return {
              ...binding,
              symbol: p.symbol,
              quantityAtoms: absQty,
              protection: {
                _tag: qty > 0n ? ('Bracket' as const) : ('EquityShortBracket' as const),
                stopPriceMicros: p.stopPriceMicros,
                stopLimitPriceMicros: p.stopLimitPriceMicros,
                profitLimitPriceMicros: p.profitLimitPriceMicros,
              },
            }
          })
          const bindingByClientId = new Map(bindings.map((binding, idx) => [binding.clientOrderId, held[idx]!]))
          const rows = seed.snapshot.history.orders.rows.map((observed) => {
            const p = bindingByClientId.get(observed.value.clientOrderId)!
            const qty = BigInt(p.quantityAtoms)
            const absQty = (qty < 0n ? -qty : qty).toString()
            const entrySide = qty > 0n ? BrokerOrderSide.Buy : BrokerOrderSide.Sell
            const exitSide = qty > 0n ? BrokerOrderSide.Sell : BrokerOrderSide.Buy
            const children = (observed.value.legs ?? []).map((child, j) => ({
              ...child,
              accountId,
              symbol: p.symbol,
              side: exitSide,
              quantityAtoms: absQty,
              status: j === 0 ? BrokerOrderStatus.Held : BrokerOrderStatus.New,
              limitPriceMicros: j === 0 ? p.stopLimitPriceMicros : p.profitLimitPriceMicros,
              ...(j === 0 ? { stopPriceMicros: p.stopPriceMicros } : {}),
              createdAt: observedAt,
              updatedAt: observedAt,
              submittedAt: observedAt,
              observedAt,
            }))
            return {
              ...observed,
              evidence: { ...observed.evidence, observedAt },
              value: {
                ...observed.value,
                accountId,
                symbol: p.symbol,
                side: entrySide,
                status: BrokerOrderStatus.Filled,
                quantityAtoms: absQty,
                filledQuantityAtoms: absQty,
                legs: children,
                createdAt: observedAt,
                updatedAt: observedAt,
                submittedAt: observedAt,
                filledAt: observedAt,
                observedAt,
              },
            }
          })
          return Result.getOrThrow(
            normalizeSnapshot(
              {
                ...seed.snapshot,
                account: { ...seed.snapshot.account, value: { ...seed.snapshot.account.value, id: accountId } },
                history: { ...seed.snapshot.history, orders: { ...seed.snapshot.history.orders, rows } },
              },
              bindings,
            ),
          )
        })()

  const orders =
    normalizedHeld !== undefined
      ? normalizedHeld.orderEvents
          .map((event) => ({ ...event.order, schemaVersion: 'bayn.order.v3' as const }))
          .toSorted((left, right) =>
            left.brokerOrderId < right.brokerOrderId ? -1 : left.brokerOrderId > right.brokerOrderId ? 1 : 0,
          )
      : []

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
    if (barMinute <= startMin) return basePx
    const frac = Math.min(1, Math.max(0, (barMinute - startMin) / Math.max(1, origin - startMin)))
    return Number((basePx * (1 + (retBps * frac) / 10_000)).toFixed(4))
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
    const close = closeAt(quote.symbol, origin)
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
    price: closeAt(trade.symbol, origin),
  }))

  const { snapshot } = streamingFixtureFromRaw({ ...raw, bars: rawBars, quotes: rawQuotes, trades: rawTrades }, query)
  const baseSession = v59SessionFixture(query.candidateSymbols, accountId, observedAt, openMs, shortAllowed, true)
  const equityShortEligibility =
    options.mutateShortEligibility !== undefined
      ? options.mutateShortEligibility(baseSession.equityShortEligibility)
      : baseSession.equityShortEligibility

  const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
  const makePricingSnapshot = (symbols: readonly string[], pricingAt: string) => {
    const pricingQuery = Result.getOrThrow(
      jevPricingQuery(draft, protocol, calendar, pricingAt, symbols, IntradaySnapshotPurpose.EntryPricing),
    )
    const endMs = Date.parse(pricingQuery.rangeEndAt)
    const quotes = symbols.map((symbol) => {
      const q = snapshot.latestQuotes[symbol]!
      const eventAt = new Date(endMs).toISOString()
      return { ...q, eventAt, ingestedAt: eventAt }
    })
    const trades = symbols.flatMap((symbol) => {
      const t = snapshot.trades.find((entry) => entry.symbol === symbol)!
      const px = closeAt(symbol, origin)
      const mk = (offset: number, relativeMs: number) => {
        const eventAt = new Date(endMs + relativeMs).toISOString()
        return { ...t, sourceOffset: String(offset), eventAt, ingestedAt: eventAt, price: px }
      }
      return [mk(1, -2_000), mk(2, 100)]
    })
    return streamingFixtureFromRaw({ bars: [], quotes, trades }, pricingQuery).snapshot
  }

  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      protocol,
      snapshot,
      xenonHistory: baseSession.xenonHistory,
      equityShortEligibility,
      ...(options.xenonFilledSymbols === undefined || options.xenonFilledSymbols.length === 0
        ? {}
        : { xenonFilledSymbols: [...options.xenonFilledSymbols] }),
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(observation.payload))
  return {
    snapshot,
    makePricingSnapshot,
    observation,
    owned,
    portfolio,
    protocol,
    draft,
    observedAt,
    openMs,
    calendar,
    sessionDate,
    protectionGroups: normalizedHeld?.protectionGroups,
  }
}

const prepareBatch = (fixture: ReturnType<typeof makeTradableFixture>, featureFlags = OBSERVED_TRIPLE_RISK_FLAGS) => {
  const expiresAt = new Date(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs).toISOString()
  return Result.getOrThrow(
    prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, { featureFlags }),
  )
}

const assertReplayCompileAndExec = async (
  fixture: ReturnType<typeof makeTradableFixture>,
  batch: Awaited<ReturnType<typeof buildBatchResultForFixture>>,
  expectedSymbol: string,
  expectedSide: 'LONG' | 'SHORT',
  featureFlags = OBSERVED_TRIPLE_RISK_FLAGS,
) => {
  const evidence = Result.getOrThrow(prepareJevDecisionEvidence(batch.prepared, batch.batchResult, batch.decidedAt))
  const target = Result.getOrThrow(decideJevEntry(evidence, { featureFlags }))
  expect(target.selectedSymbols).toEqual([expectedSymbol])
  expect(Math.sign(target.targetWeights[expectedSymbol]!)).toBe(expectedSide === 'SHORT' ? -1 : 1)

  const coldBatch = Result.getOrThrow(
    reproduceJevTradingSignalBatchEvidence(fixture.observation.payload, batch.plan, { featureFlags }),
  )
  expect(coldBatch.plan.batchId).toBe(batch.plan.batchId)

  const coldTarget = withVerifiedJevTargetCapture(() =>
    Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(JSON.parse(JSON.stringify(target))),
  )
  const replay = Result.getOrThrow(coldTarget.result)
  expect(coldTarget.capture.source?.plan.batchId).toBe(batch.plan.batchId)

  const pricing = fixture.makePricingSnapshot([expectedSymbol], replay.decidedAt)
  const compiled = Result.getOrThrow(compileJevEntry(replay, fixture.snapshot, pricing, { featureFlags }))
  const doc = await buildAndDecodeExecutionDoc(fixture, compiled)
  expect(doc.dispatchable).toBe(true)
  expect(doc.deltaRisk.map((risk) => risk.evaluation.decision.outcome)).toEqual([RiskOutcome.Approved])
  expect(doc.targetPlan.intentTargets.map((t) => [t.symbol, t.side])).toEqual([
    [expectedSymbol, expectedSide === 'SHORT' ? 'SELL' : 'BUY'],
  ])
  return { target, doc }
}

describe('V60 observed P2 tradable pre-Jev admission', () => {
  test.each(['LONG', 'SHORT'] as const)(
    'promotes affordable %s runner-up when top-scoring high-priced leg cannot fund 1 whole share under 3x BP cap',
    async (side) => {
      const sign = side === 'LONG' ? 1 : -1
      const fixture = makeTradableFixture({
        shortAllowed: side === 'SHORT',
        buyingPowerMicros: side === 'SHORT' ? '600000000' : '400000000',
        priceFor: (s) => (s === 'NFLX' ? 950 : s === 'AAPL' ? 180 : s === 'QQQ' ? 520 : s === 'IWM' ? 220 : 100),
        retFor: (s) => sign * (s === 'NFLX' ? 120 : s === 'AAPL' ? 95 : s === 'QQQ' ? 40 : s === 'IWM' ? 35 : 15),
        bidSizeFor: () => 5_000,
        askSizeFor: () => 5_000,
      })

      const batch = await buildBatchResultForFixture(fixture, OBSERVED_TRIPLE_RISK_FLAGS, {
        responseFor: (sym, req) => makeV59Response(req, sym === 'AAPL' ? HIGH_QUALITY : BASE_QUALITY),
      })

      expect(batch.calledSymbols.length).toBeLessThanOrEqual(3)
      expect(batch.calledSymbols).not.toContain('NFLX')
      expect(batch.calledSymbols).not.toContain('QQQ')
      expect(batch.calledSymbols).toContain('AAPL')
      expect(batch.calledSymbols).toContain('IWM')

      const nflxCandidate = batch.plan.candidates.find((c) => c.symbol === 'NFLX')
      expect(nflxCandidate?.status).toBe(JevCandidatePlanStatus.Excluded)
      if (nflxCandidate?.status === JevCandidatePlanStatus.Excluded) {
        expect(nflxCandidate.reason).toBe(JevEntryExclusion.DeterministicSignal)
      }

      const { target, doc } = await assertReplayCompileAndExec(fixture, batch, 'AAPL', side)
      // AAPL is funded proportionally alongside affordable AMD ($100) within the constrained BP cap (1 share each).
      expect(BigInt(doc.targetPlan.intentTargets[0]!.quantityAtoms) / quantityScale).toBe(1n)

      // Tampering selectedSymbols with excluded NFLX must fail closed
      const tampered = { ...JSON.parse(JSON.stringify(target)), selectedSymbols: ['NFLX'] }
      expect(Result.isFailure(Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(tampered))).toBe(
        true,
      )
    },
  )

  test('promotes AAPL runner-up when pinned earlier fill leaves ~$11 remaining 3x open risk', async () => {
    const fixture = makeTradableFixture({
      minute: 181,
      shortAllowed: false,
      xenonFilledSymbols: ['AVGO'],
      held: [
        {
          symbol: 'AVGO',
          quantityAtoms: (1_045n * quantityScale).toString(),
          marketPriceMicros: '100000000',
          stopPriceMicros: '90200000',
          stopLimitPriceMicros: '90000000',
          profitLimitPriceMicros: '120000000',
        },
      ],
      priceFor: (s) => (s === 'NFLX' ? 950 : s === 'AAPL' ? 180 : 100),
      retFor: (s) => (s === 'AVGO' ? 130 : s === 'NFLX' ? 120 : s === 'AAPL' ? 95 : s === 'QQQ' ? 35 : 15),
    })

    const cap = entryCapacity(fixture.owned.verified, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS })
    expect(cap).not.toBeNull()
    expect(cap!.remainingOpenRiskMicros).toBeGreaterThan(3_100_000n)
    expect(cap!.remainingOpenRiskMicros).toBeLessThan(16_000_000n)

    const batch = await buildBatchResultForFixture(fixture, OBSERVED_TRIPLE_RISK_FLAGS, {
      responseFor: (sym, req) => makeV59Response(req, sym === 'AAPL' ? HIGH_QUALITY : BASE_QUALITY),
    })

    expect(batch.calledSymbols.length).toBeLessThanOrEqual(3)
    expect(batch.calledSymbols).not.toContain('AVGO')
    expect(batch.calledSymbols).not.toContain('NFLX')
    expect(batch.calledSymbols).toContain('AAPL')

    const { doc } = await assertReplayCompileAndExec(fixture, batch, 'AAPL', 'LONG')
    expect(doc.targetPlan.intentTargets.map((t) => t.symbol)).toEqual(['AAPL'])
  })

  test('sizes partial sparse COHR SHORT to displayed bid depth and promotes NVDA when COHR has zero whole shares', async () => {
    // Under #17887, partial sparse P2 SHORT depth (bidSize=100) is capped and funded at 100 whole shares.
    const partial = makeTradableFixture({
      shortAllowed: true,
      priceFor: () => 100,
      retFor: (s) => -(s === 'COHR' ? 120 : s === 'NVDA' ? 95 : s === 'QQQ' ? 35 : 15),
      bidSizeFor: (s) => (s === 'COHR' || s === 'NVDA' ? 100 : 5_000),
      askSizeFor: () => 5_000,
      volumeFor: () => 50_000,
    })
    const partialBatch = await buildBatchResultForFixture(partial, OBSERVED_TRIPLE_RISK_FLAGS, {
      responseFor: (sym, req) => makeV59Response(req, sym === 'COHR' ? HIGH_QUALITY : BASE_QUALITY),
    })
    expect(partialBatch.calledSymbols).toContain('COHR')
    const { doc: partialDoc } = await assertReplayCompileAndExec(partial, partialBatch, 'COHR', 'SHORT')
    expect(BigInt(partialDoc.targetPlan.intentTargets[0]!.quantityAtoms) / quantityScale).toBe(100n)

    // With bidSize=0.5 (passes quote bidSize>0 check, floors to 0 whole shares), COHR is excluded pre-Jev
    // even in preflight and liquid NVDA SHORT is promoted.
    const fixture = makeTradableFixture({
      shortAllowed: true,
      priceFor: () => 100,
      retFor: (s) => -(s === 'COHR' ? 120 : s === 'NVDA' ? 95 : s === 'QQQ' ? 35 : 15),
      bidSizeFor: (s) => (s === 'COHR' ? 0.5 : s === 'NVDA' ? 100 : 5_000),
      askSizeFor: () => 5_000,
      volumeFor: () => 50_000,
    })

    // Preflight must not even request borrow eligibility for unfundable sparse COHR SHORT
    const preOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(
        fixture.owned.verified,
        undefined,
        { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS },
        'preflight',
      ),
    )
    const preContexts = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(fixture.owned.verified, {
        ...preOpts,
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
      }),
    )
    expect(preContexts.map((c) => c.order.symbol)).not.toContain('COHR')
    expect(preContexts.map((c) => c.order.symbol)).toContain('NVDA')

    const batch = await buildBatchResultForFixture(fixture, OBSERVED_TRIPLE_RISK_FLAGS, {
      responseFor: (sym, req) => makeV59Response(req, sym === 'NVDA' ? HIGH_QUALITY : BASE_QUALITY),
    })

    expect(batch.calledSymbols.length).toBeLessThanOrEqual(3)
    expect(batch.calledSymbols).not.toContain('COHR')
    expect(batch.calledSymbols).toContain('NVDA')

    const { target } = await assertReplayCompileAndExec(fixture, batch, 'NVDA', 'SHORT')
    expect(target.shortLiquidityGateDecisions?.map((d) => d.symbol)).toEqual(['NVDA'])
  })

  test('sizes partial mega-cap AMD SHORT to 25% prior-1m volume cap and excludes zero-share volume', async () => {
    // Under #17887, partial AMD volume=1,000 (25% = 250 shares) is admitted and funded at exact 250 shares.
    const partial = makeTradableFixture({
      shortAllowed: true,
      priceFor: () => 100,
      retFor: (s) => -(s === 'AMD' ? 120 : s === 'NVDA' ? 95 : s === 'MSFT' ? 90 : s === 'QQQ' ? 35 : 15),
      volumeFor: (s) => (s === 'AMD' ? 1_000 : 50_000),
    })
    const partialBatch = await buildBatchResultForFixture(partial, OBSERVED_TRIPLE_RISK_FLAGS, {
      responseFor: (sym, req) => makeV59Response(req, sym === 'AMD' ? HIGH_QUALITY : BASE_QUALITY),
    })
    expect(partialBatch.calledSymbols).toEqual(['AMD', 'MSFT', 'QQQ'])
    const { doc: partialDoc } = await assertReplayCompileAndExec(partial, partialBatch, 'AMD', 'SHORT')
    expect(BigInt(partialDoc.targetPlan.intentTargets[0]!.quantityAtoms) / quantityScale).toBe(250n)

    // With volume=3 (25% = 0 whole shares), AMD is excluded pre-Jev and NVDA is promoted.
    const blocked = makeTradableFixture({
      shortAllowed: true,
      priceFor: () => 100,
      retFor: (s) => -(s === 'AMD' ? 120 : s === 'NVDA' ? 95 : s === 'MSFT' ? 90 : s === 'QQQ' ? 35 : 15),
      volumeFor: (s) => (s === 'AMD' ? 3 : 50_000),
    })

    const blockedBatch = await buildBatchResultForFixture(blocked, OBSERVED_TRIPLE_RISK_FLAGS, {
      responseFor: (sym, req) => makeV59Response(req, sym === 'NVDA' ? HIGH_QUALITY : BASE_QUALITY),
    })
    expect(blockedBatch.calledSymbols).not.toContain('AMD')
    expect(blockedBatch.calledSymbols).toContain('NVDA')
    expect(blockedBatch.calledSymbols).toEqual(['MSFT', 'NVDA', 'QQQ'])
    await assertReplayCompileAndExec(blocked, blockedBatch, 'NVDA', 'SHORT')

    // Boundary control: bar.volume = 4,100 -> 25% = 1,025 shares.
    const boundary = makeTradableFixture({
      shortAllowed: true,
      priceFor: () => 100,
      retFor: (s) => -(s === 'AMD' ? 120 : s === 'NVDA' ? 95 : s === 'MSFT' ? 90 : s === 'QQQ' ? 35 : 15),
      volumeFor: (s) => (s === 'AMD' ? 4_100 : 50_000),
    })
    const boundaryBatch = prepareBatch(boundary, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(requestedCandidateSymbols(boundaryBatch.plan)).toEqual(['AMD', 'MSFT', 'QQQ'])
  })

  test('preserves benchmark veto while promoting fundable ETF when aligned benchmark cannot fund 1 share', async () => {
    const tighterQqq = (symbol: string, close: number) =>
      symbol === 'QQQ' ? 0.01 : Math.max(0.01, Number((close * 0.0001).toFixed(2)))
    const contrary = makeTradableFixture({
      shortAllowed: true,
      buyingPowerMicros: '300000000',
      priceFor: (s) => (s === 'QQQ' ? 520 : s === 'IWM' ? 220 : 100),
      spreadHalfFor: tighterQqq,
      retFor: (s) => (s === 'QQQ' ? -35 : s === 'IWM' ? 25 : s === 'AMD' ? 95 : 15),
    })
    expect(requestedCandidateSymbols(prepareBatch(contrary).plan)).toEqual([])

    const aligned = makeTradableFixture({
      shortAllowed: false,
      buyingPowerMicros: '300000000',
      priceFor: (s) => (s === 'QQQ' ? 520 : s === 'IWM' ? 220 : 100),
      spreadHalfFor: tighterQqq,
      retFor: (s) => (s === 'QQQ' ? 35 : s === 'IWM' ? 30 : s === 'AMD' ? 95 : 15),
    })
    const alignedContexts = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(aligned.owned.verified, {
        ...Result.getOrThrow(
          resolveXenonV59LiveSignalOptions(aligned.owned.verified, undefined, {
            featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
          }),
        ),
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
      }),
    )
    expect(alignedContexts.map((c) => c.order.symbol)).toContain('IWM')
    expect(alignedContexts.map((c) => c.order.symbol)).not.toContain('QQQ')
    expect(alignedContexts[0]!.rqBps).toBeCloseTo(35, 4)

    const alignedBatch = await buildBatchResultForFixture(aligned, OBSERVED_TRIPLE_RISK_FLAGS, {
      responseFor: (sym, req) => makeV59Response(req, sym === 'IWM' ? HIGH_QUALITY : BASE_QUALITY),
    })
    expect(alignedBatch.calledSymbols).not.toContain('QQQ')
    expect(alignedBatch.calledSymbols).toContain('IWM')
    await assertReplayCompileAndExec(aligned, alignedBatch, 'IWM', 'LONG')
  })

  test('returns zero Jev calls when entryCapacity is exhausted and excludes saturated clusters', () => {
    // Exhausted open risk (2 large held positions with wide stops exceed 1,125bp aggregate cap)
    const exhausted = makeTradableFixture({
      shortAllowed: false,
      held: [
        {
          symbol: 'AMZN',
          quantityAtoms: (700n * quantityScale).toString(),
          marketPriceMicros: '100000000',
          stopPriceMicros: '90200000',
          stopLimitPriceMicros: '90000000',
          profitLimitPriceMicros: '120000000',
        },
        {
          symbol: 'META',
          quantityAtoms: (700n * quantityScale).toString(),
          marketPriceMicros: '100000000',
          stopPriceMicros: '90200000',
          stopLimitPriceMicros: '90000000',
          profitLimitPriceMicros: '120000000',
        },
      ],
      retFor: (s) => (s === 'AMD' ? 110 : s === 'MSFT' ? 95 : s === 'QQQ' ? 35 : 15),
    })
    expect(entryCapacity(exhausted.owned.verified, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS })).toBeNull()
    expect(requestedCandidateSymbols(prepareBatch(exhausted).plan)).toEqual([])

    // Saturated MEGACAP_TECH:LONG (2 held positions, still plenty of open risk)
    const saturated = makeTradableFixture({
      shortAllowed: false,
      held: [
        {
          symbol: 'AMZN',
          quantityAtoms: (10n * quantityScale).toString(),
          marketPriceMicros: '100000000',
          stopPriceMicros: '98500000',
          stopLimitPriceMicros: '98000000',
          profitLimitPriceMicros: '110000000',
        },
        {
          symbol: 'META',
          quantityAtoms: (10n * quantityScale).toString(),
          marketPriceMicros: '100000000',
          stopPriceMicros: '98500000',
          stopLimitPriceMicros: '98000000',
          profitLimitPriceMicros: '110000000',
        },
      ],
      retFor: (s) => (s === 'AMD' ? 110 : s === 'MSFT' ? 95 : s === 'AAPL' ? 85 : s === 'QQQ' ? 35 : 15),
    })
    const cap = entryCapacity(saturated.owned.verified, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS })
    expect(cap).not.toBeNull()
    expect(cap!.heldClusterDirectionCounts.get('MEGACAP_TECH:LONG')).toBe(2)

    const opts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(saturated.owned.verified, undefined, {
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
      }),
    )
    expect(opts.eligibleObservedP2Order).toBeDefined()
    const probeOrders = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(
        {
          ...saturated.owned.verified,
          portfolio: {
            ...saturated.owned.verified.portfolio,
            brokerState: { ...saturated.owned.verified.portfolio.brokerState, positions: [] },
          },
        },
        { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS },
      ),
    )
    const megaOrder = probeOrders.find((c) => c.order.symbol === 'MSFT')?.order
    const semiOrder = probeOrders.find((c) => c.order.symbol === 'AMD')?.order
    expect(megaOrder).toBeDefined()
    expect(semiOrder).toBeDefined()
    expect(Result.getOrThrow(opts.eligibleObservedP2Order!(megaOrder!))).toBe(false)
    expect(Result.getOrThrow(opts.eligibleObservedP2Order!(semiOrder!))).toBe(true)
  })

  test('never selects after negative Jev, never backfills across clusters, breaks ties deterministically, and preserves V59/flag-off', async () => {
    // 1. Negative Jev on promoted runner-up selects nothing
    const runnerUpNeg = makeTradableFixture({
      shortAllowed: false,
      buyingPowerMicros: '400000000',
      priceFor: (s) => (s === 'NFLX' ? 950 : s === 'AAPL' ? 180 : s === 'QQQ' ? 520 : 100),
      retFor: (s) => (s === 'NFLX' ? 120 : s === 'AAPL' ? 95 : s === 'QQQ' ? 35 : 5),
    })
    const negBatch = await buildBatchResultForFixture(runnerUpNeg, OBSERVED_TRIPLE_RISK_FLAGS, {
      responseFor: (_sym, req) => makeV59Response(req, VETO_QUALITY),
    })
    expect(negBatch.calledSymbols).toEqual(['AAPL'])
    const negTarget = Result.getOrThrow(decideJevEntry(negBatch.evidence, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS }))
    expect(negTarget.selectedSymbols).toEqual([])
    expect(negTarget.entryPlanRejections['AAPL']).toBe('UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS')

    // 2. All peers in SEMICONDUCTORS unfundable (0 whole shares) -> no cross-cluster backfill into second MEGACAP_TECH leg
    const allSemisUnfundable = makeTradableFixture({
      shortAllowed: true,
      priceFor: () => 100,
      retFor: (s) =>
        -(s === 'AMD' ? 120 : s === 'NVDA' ? 110 : s === 'MSFT' ? 95 : s === 'AAPL' ? 90 : s === 'QQQ' ? 35 : 15),
      volumeFor: (s) => (['AMD', 'AVGO', 'COHR', 'INTC', 'MRVL', 'MU', 'NVDA', 'SMH'].includes(s) ? 3 : 50_000),
      bidSizeFor: (s) => (s === 'COHR' ? 0.5 : 5_000),
    })
    const noBackfillBatch = prepareBatch(allSemisUnfundable, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(requestedCandidateSymbols(noBackfillBatch.plan)).toEqual(['MSFT', 'QQQ'])

    // 3. Deterministic tie-breaking across tied runner-ups and exact replay
    const tied = makeTradableFixture({
      shortAllowed: false,
      buyingPowerMicros: '400000000',
      priceFor: (s) => (s === 'NFLX' ? 950 : s === 'AAPL' ? 180 : s === 'AMZN' ? 180 : s === 'QQQ' ? 520 : 100),
      retFor: (s) => (s === 'NFLX' ? 120 : s === 'AAPL' || s === 'AMZN' ? 95 : s === 'QQQ' ? 35 : 5),
    })
    const run1 = prepareBatch(tied, OBSERVED_TRIPLE_RISK_FLAGS)
    const run2 = prepareBatch(tied, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(run1.plan.batchId).toBe(run2.plan.batchId)
    expect(requestedCandidateSymbols(run1.plan)).toEqual(['AAPL'])
    const replayedTie = Result.getOrThrow(
      reproduceJevTradingSignalBatchEvidence(tied.observation.payload, run1.plan, {
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
      }),
    )
    expect(replayedTie.plan.batchId).toBe(run1.plan.batchId)
    const reqCand = run1.plan.candidates.find((c) => c.symbol === 'AAPL')
    expect(reqCand?.status).toBe(JevCandidatePlanStatus.Requested)
    if (reqCand?.status === JevCandidatePlanStatus.Requested) {
      expect(
        Result.getOrThrow(
          reproduceJevRequestFromObservation(reqCand.request, tied.observation.payload, {
            featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
          }),
        ).requestHash,
      ).toBe(reqCand.request.requestHash)
    }

    // 4. Unfundable core cluster must not consume budget and starve ETF below $3,000 minOrderNotionalUsd
    const etfPreserved = makeTradableFixture({
      shortAllowed: false,
      buyingPowerMicros: '400000000',
      priceFor: (s) => (s === 'NFLX' ? 950 : s === 'QQQ' ? 200 : 100),
      retFor: (s) => (s === 'NFLX' ? 120 : s === 'AMD' ? 115 : s === 'QQQ' ? 35 : 5),
      volumeFor: () => 50_000,
    })
    const etfBatch = prepareBatch(etfPreserved, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(requestedCandidateSymbols(etfBatch.plan)).toContain('QQQ')

    // 5. V59 & V60 with observedRanking=false stay completely untouched
    const v59 = makeTradableFixture({
      protocolDocument: candidateJevProtocolV59Document,
      shortAllowed: false,
      buyingPowerMicros: '400000000',
      priceFor: (s) => (s === 'NFLX' ? 950 : s === 'AAPL' ? 180 : 100),
      retFor: (s) => (s === 'NFLX' ? 120 : s === 'AAPL' ? 95 : s === 'QQQ' ? 35 : 5),
    })
    const v59Off = prepareBatch(v59, OBSERVED_OFF_FLAGS)
    const v59On = prepareBatch(v59, OBSERVED_ON_FLAGS)
    expect(v59On.plan.batchId).toBe(v59Off.plan.batchId)

    const v60Off = makeTradableFixture({
      shortAllowed: false,
      buyingPowerMicros: '400000000',
      priceFor: (s) => (s === 'NFLX' ? 950 : s === 'AAPL' ? 180 : 100),
      retFor: (s) => (s === 'NFLX' ? 120 : s === 'AAPL' ? 95 : s === 'QQQ' ? 35 : 5),
    })
    const v60OffOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(v60Off.owned.verified, undefined, { featureFlags: OBSERVED_OFF_FLAGS }),
    )
    expect(v60OffOpts.eligibleObservedP2Order).toBeUndefined()
  })

  test('retains intermediate 2-core BP-scaled SHORT candidate when single-leg fails liquidity and max-basket funds zero shares', async () => {
    const intermediateShort = makeTradableFixture({
      shortAllowed: true,
      buyingPowerMicros: '600000000',
      priceFor: (s) => (s === 'AMD' ? 180 : s === 'QQQ' ? 520 : 100),
      retFor: (s) => -(s === 'AMD' ? 120 : s === 'AAPL' ? 110 : s === 'QQQ' ? 35 : 5),
      volumeFor: (s) => (s === 'AMD' ? 4 : 50_000),
    })

    const batch = prepareBatch(intermediateShort, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(requestedCandidateSymbols(batch.plan)).toEqual(['AAPL', 'AMD'])

    const liveBatch = await buildBatchResultForFixture(intermediateShort, OBSERVED_TRIPLE_RISK_FLAGS, {
      responseFor: (sym, req) => makeV59Response(req, sym === 'AMD' ? HIGH_QUALITY : BASE_QUALITY),
    })
    expect(liveBatch.calledSymbols).toEqual(['AAPL', 'AMD'])
    const evidence = Result.getOrThrow(
      prepareJevDecisionEvidence(liveBatch.prepared, liveBatch.batchResult, liveBatch.decidedAt),
    )
    const target = Result.getOrThrow(decideJevEntry(evidence, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS }))
    expect(target.selectedSymbols).toContain('AMD')
    const pricing = intermediateShort.makePricingSnapshot(target.selectedSymbols, target.decidedAt)
    const compiled = Result.getOrThrow(
      compileJevEntry(target, intermediateShort.snapshot, pricing, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS }),
    )
    const doc = await buildAndDecodeExecutionDoc(intermediateShort, compiled)
    const amdTarget = doc.targetPlan.intentTargets.find((t) => t.symbol === 'AMD')
    expect(amdTarget).toBeDefined()
    expect(amdTarget!.side).toBe(OrderSide.Sell)
    expect(BigInt(amdTarget!.quantityAtoms) / quantityScale).toBe(1n)
  })

  test('propagates JevContractError from observed P2 funding evaluation instead of silently excluding the candidate', () => {
    const fixture = makeTradableFixture({
      shortAllowed: true,
      priceFor: () => 100,
      retFor: (s) => -(s === 'AMD' ? 120 : s === 'AAPL' ? 110 : s === 'QQQ' ? 35 : 15),
      bidSizeFor: (s) => (s === 'AMD' ? 10_000_000 : 5_000),
    })
    const expiresAt = new Date(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs).toISOString()
    const batchRes = prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, {
      featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
    })
    expect(Result.isFailure(batchRes)).toBe(true)
    if (Result.isFailure(batchRes)) {
      expect(batchRes.failure._tag).toBe('JevContractError')
    }

    const cleanFixture = makeTradableFixture({
      shortAllowed: false,
      priceFor: () => 100,
      retFor: (s) => (s === 'AMD' ? 120 : s === 'AAPL' ? 110 : s === 'QQQ' ? 35 : 15),
    })
    let calls = 0
    const sentinel = new JevContractError({ message: 'synthetic observed funding failure' })
    const evalRes = evaluateXenonPlanWithFullBasket(cleanFixture.owned.verified, {
      graceMinutes: 2,
      featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
      eligibleObservedP2Order: () => {
        calls += 1
        return Result.fail(sentinel)
      },
    })
    expect(calls).toBe(1)
    expect(Result.isFailure(evalRes)).toBe(true)
    if (Result.isFailure(evalRes)) {
      expect(evalRes.failure.message).toBe('synthetic observed funding failure')
    }
  })

  test('applies pinned underfilled ETF fill ceiling before checking pending core SHORT funding eligibility', () => {
    const fixture = makeTradableFixture({
      minute: 181,
      shortAllowed: true,
      xenonFilledSymbols: ['QQQ'],
      held: [
        {
          symbol: 'QQQ',
          quantityAtoms: (-10n * quantityScale).toString(),
          marketPriceMicros: '99650000',
          averageEntryPriceMicros: '99650000',
          stopPriceMicros: '104000000',
          stopLimitPriceMicros: '104200000',
          profitLimitPriceMicros: '85000000',
        },
      ],
      priceFor: () => 100,
      retFor: (s) => -(s === 'AMD' ? 120 : s === 'NVDA' ? 95 : s === 'MSFT' ? 90 : s === 'QQQ' ? 35 : 15),
      volumeFor: (s) => (s === 'AMD' ? 100 : 50_000),
    })

    const batch = prepareBatch(fixture, OBSERVED_TRIPLE_RISK_FLAGS)
    const requested = requestedCandidateSymbols(batch.plan)
    expect(requested).not.toContain('QQQ')
    expect(requested).toContain('AMD')
    expect(requested).toContain('MSFT')
    expect(requested).not.toContain('NVDA')

    // When all MEGACAP_TECH peers are unfundable, the pinned ETF grows from ~$51,855 to the full
    // $135,000 cap, lowering the held-fill ceiling from ~1.92% (~21 sh) to ~0.74% (~8 sh).
    // Reconciling the pinned ETF notional must retain AMD with prior1mVolume=40 (25% = 10 sh).
    const reconciled = makeTradableFixture({
      minute: 181,
      shortAllowed: true,
      xenonFilledSymbols: ['QQQ'],
      held: [
        {
          symbol: 'QQQ',
          quantityAtoms: (-10n * quantityScale).toString(),
          marketPriceMicros: '99650000',
          averageEntryPriceMicros: '99650000',
          stopPriceMicros: '104000000',
          stopLimitPriceMicros: '104200000',
          profitLimitPriceMicros: '85000000',
        },
      ],
      priceFor: () => 100,
      retFor: (s) => -(s === 'AMD' ? 120 : s === 'MSFT' ? 90 : s === 'QQQ' ? 35 : 15),
      volumeFor: (s) => (s === 'AMD' ? 40 : s === 'QQQ' ? 50_000 : 1),
      bidSizeFor: (s) => (s === 'AMD' || s === 'QQQ' ? 5_000 : 10),
    })
    const reconciledBatch = prepareBatch(reconciled, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(requestedCandidateSymbols(reconciledBatch.plan)).toEqual(['AMD'])

    // Under #17887, partial AMD volume=40 (25% = 10 shares) remains fundable alongside liquid MSFT
    // because the SHORT volume cap shrinks perOrderUpperShares instead of failing closed.
    const partialWithEtf = makeTradableFixture({
      minute: 181,
      shortAllowed: true,
      xenonFilledSymbols: ['QQQ'],
      held: [
        {
          symbol: 'QQQ',
          quantityAtoms: (-10n * quantityScale).toString(),
          marketPriceMicros: '99650000',
          averageEntryPriceMicros: '99650000',
          stopPriceMicros: '104000000',
          stopLimitPriceMicros: '104200000',
          profitLimitPriceMicros: '85000000',
        },
      ],
      priceFor: () => 100,
      retFor: (s) => -(s === 'AMD' ? 120 : s === 'MSFT' ? 90 : s === 'QQQ' ? 35 : 15),
      volumeFor: (s) => (s === 'AMD' ? 40 : s === 'QQQ' || s === 'MSFT' ? 50_000 : 1),
      bidSizeFor: (s) => (s === 'AMD' || s === 'QQQ' || s === 'MSFT' ? 5_000 : 10),
    })
    const partialWithEtfBatch = prepareBatch(partialWithEtf, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(requestedCandidateSymbols(partialWithEtfBatch.plan)).toEqual(['AMD', 'MSFT'])

    // Real price/whole-share heldCapPpb boundary:
    // With QQQ pinned at -10 shares (~$996.50 fill), a 2-core projection (~$51.8k QQQ) gives AMD ~$2,075 (>= $1,200),
    // but when all MEGACAP_TECH peers are unfundable, QQQ expands to ~$135k and heldCapPpb shrinks AMD below $1,200.
    // Fixed-point reconciliation must drop AMD cleanly instead of emitting an unfundable order.
    const reconciledDrop = makeTradableFixture({
      minute: 181,
      shortAllowed: true,
      xenonFilledSymbols: ['QQQ'],
      held: [
        {
          symbol: 'QQQ',
          quantityAtoms: (-10n * quantityScale).toString(),
          marketPriceMicros: '99650000',
          averageEntryPriceMicros: '99650000',
          stopPriceMicros: '104000000',
          stopLimitPriceMicros: '104200000',
          profitLimitPriceMicros: '85000000',
        },
      ],
      priceFor: (s) => (s === 'AMD' ? 1_200 : 100),
      retFor: (s) => -(s === 'AMD' ? 120 : s === 'MSFT' ? 90 : s === 'QQQ' ? 35 : 15),
      volumeFor: (s) => (s === 'AMD' || s === 'QQQ' ? 50_000 : 3),
      bidSizeFor: (s) => (s === 'AMD' || s === 'QQQ' ? 5_000 : 0.5),
    })
    const reconciledDropBatch = prepareBatch(reconciledDrop, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(requestedCandidateSymbols(reconciledDropBatch.plan)).toEqual([])

    // When QQQ holds -20 shares (~$1,993 fill), even the expanded $135k ETF cap allows ~$1,594 (>= $1,200),
    // so reconciliation retains AMD.
    const reconciledRetain = makeTradableFixture({
      minute: 181,
      shortAllowed: true,
      xenonFilledSymbols: ['QQQ'],
      held: [
        {
          symbol: 'QQQ',
          quantityAtoms: (-20n * quantityScale).toString(),
          marketPriceMicros: '99650000',
          averageEntryPriceMicros: '99650000',
          stopPriceMicros: '104000000',
          stopLimitPriceMicros: '104200000',
          profitLimitPriceMicros: '85000000',
        },
      ],
      priceFor: (s) => (s === 'AMD' ? 1_200 : 100),
      retFor: (s) => -(s === 'AMD' ? 120 : s === 'MSFT' ? 90 : s === 'QQQ' ? 35 : 15),
      volumeFor: (s) => (s === 'AMD' || s === 'QQQ' ? 50_000 : 3),
      bidSizeFor: (s) => (s === 'AMD' || s === 'QQQ' ? 5_000 : 0.5),
    })
    const reconciledRetainBatch = prepareBatch(reconciledRetain, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(requestedCandidateSymbols(reconciledRetainBatch.plan)).toEqual(['AMD'])

    // Explicit non-monotone predicate cycle: AMD is only allowed under the 1-core ETF notional (>= $100k),
    // while MSFT is always allowed. Reconciliation must settle on the self-consistent [MSFT] basket.
    const cyclePlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(partialWithEtf.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
        eligibleObservedP2Order: (order, pinnedOrders) => {
          if (order.symbol === 'AMD') {
            const pinnedEtf = pinnedOrders?.find((p) => p.symbol === 'QQQ')
            return Result.succeed(pinnedEtf !== undefined && pinnedEtf.notionalMicros >= 100_000_000_000n)
          }
          return Result.succeed(true)
        },
      }),
    )
    expect(cyclePlan.featureContexts.map((c) => c.order.symbol)).toEqual(['MSFT'])
  })

  test('selectObservedP2Candidates excludedEntrySymbols preserves benchmark, median, and pinned legs while feeding the single selector', () => {
    const meta: readonly XenonSymbolMeta[] = v52CandidateSymbols.map((symbol) => {
      const [baseHalfSpreadBps, tobUsd] = defaultXenonFrozenRankingInputs[symbol]
      return {
        symbol,
        baseHalfSpreadBps,
        tobUsd,
        cluster: portfolioRiskClusterForSymbol(symbol) ?? 'OTHER',
      }
    })
    const n = meta.length
    const c150 = meta.map(() => 100)
    const cm = meta.map((m) =>
      m.symbol === 'QQQ'
        ? 100.35
        : m.symbol === 'AMD'
          ? 101.2
          : m.symbol === 'NVDA'
            ? 100.95
            : m.symbol === 'AVGO'
              ? 100.85
              : m.symbol === 'MSFT'
                ? 101.1
                : 100.15,
    )
    const quotes = cm.map((px, i) => {
      const half = meta[i]!.symbol === 'QQQ' ? 0.005 : 0.01
      return {
        bidPrice: px - half,
        askPrice: px + half,
        midPrice: px,
        spreadBps: ((2 * half) / px) * 10_000,
        bidNotionalUsd: 50_000,
        askNotionalUsd: 50_000,
      }
    })
    const windowStats = cm.map(() => ({
      barCount: 30,
      windowDollarVolumeUsd: 5_000_000,
      pathEfficiency: 0.8,
      retRecentBps: 5,
      windowVwap: 100,
    }))
    const baseInput = {
      policy: defaultXenonIntradayCorePolicy,
      symbols: meta,
      cm,
      c150,
      valM: Array.from({ length: n }, () => true),
      val150: Array.from({ length: n }, () => true),
      atr: Array.from({ length: n }, () => 120),
      dvol: Array.from({ length: n }, () => 50_000_000),
      observed: { quotes, windowStats },
      pinnedSymbols: new Set(['AVGO']),
    }
    const base = selectObservedP2Candidates(baseInput)
    const excluded = selectObservedP2Candidates({
      ...baseInput,
      excludedEntrySymbols: new Set(['AMD', 'QQQ', 'AVGO']),
    })
    expect(excluded.rqBps).toBe(base.rqBps)
    expect(excluded.rqBenchmarkAtr10Bps).toBe(base.rqBenchmarkAtr10Bps)
    expect(excluded.side).toBe(base.side)
    expect(excluded.coreLegs.some((leg) => leg.sym === 'AVGO' && leg.pinned)).toBe(true)
    expect(excluded.coreLegs.map((leg) => leg.sym)).not.toContain('AMD')
    expect(excluded.etfLegs.map((leg) => leg.sym)).not.toContain('QQQ')
    const contraryCm = cm.map((px, i) => (meta[i]!.symbol === 'QQQ' ? 99.65 : px))
    const contraryQuotes = quotes.map((q, i) =>
      meta[i]!.symbol === 'QQQ'
        ? { ...q, bidPrice: 99.645, askPrice: 99.655, midPrice: 99.65, spreadBps: (0.01 / 99.65) * 10_000 }
        : q,
    )
    const vetoed = selectObservedP2Candidates({
      ...baseInput,
      cm: contraryCm,
      observed: { quotes: contraryQuotes, windowStats },
      excludedEntrySymbols: new Set(['QQQ']),
    })
    expect(vetoed.rqBps).toBeLessThan(0)
    expect(vetoed.side).toBeNull()
    expect(vetoed.coreLegs).toEqual([])
  })
})
