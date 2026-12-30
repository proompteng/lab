import { describe, expect, test } from 'bun:test'
import { Effect, Option, Result, Schema } from 'effect'

import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { RiskOutcome } from '../execution/contracts'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { regularEquitySessions } from '../market-hours'
import { CandidateObservationStore } from '../observe-composition/candidate-observation'
import { quantityScale } from '../quantity'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { strictParseOptions } from '../schemas'
import { decodeRegisteredJevExecutionDecisionDocument } from '../shadow-decision-contract'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { JevContractError } from './contract'
import {
  decideJevEntry,
  JevEntryTargetSchema,
  prepareJevDecisionEvidence,
  withVerifiedJevTargetCapture,
} from './decision'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { decodeJevPortfolio, JevPurpose } from './portfolio'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document, jevBehaviorHash } from './protocol'
import { v60EquityPolicyHash } from './protocol-schema'
import {
  compileJevEntry,
  JevAwaitingEvidence,
  jevObservedP2BasisQuery,
  jevPricingQuery,
  loadNativeEntryObservation,
} from './runtime'
import { v59SessionFixture } from './v59-xenon-cutover.test-support'
import {
  buildAndDecodeExecutionDoc,
  buildBatchResultForFixture,
  makeScaleFixture,
  OBSERVED_OFF_FLAGS,
  OBSERVED_ON_FLAGS,
  OBSERVED_TRIPLE_RISK_FLAGS,
  PAPER_ACCOUNT_BP_MICROS,
  PAPER_ACCOUNT_EQUITY_MICROS,
  type HeldPositionSpec,
} from './xenon-risk.test-support'
import type { BaynFeatureFlags } from '../feature-flags/catalog'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { makeV59Response } from './v59-xenon-cutover.test-support'
import type { V59XenonJevRequest } from './v59-xenon-jev-questions'
import {
  computeObservedAtr10Bps,
  evaluateObservedP2LegEconomics,
  OBSERVED_P2_RANKING_CONFIG,
} from '../strategy/xenon-intraday-core/observed-ranking'
import { evaluateObservedP2SubmitBasis } from './observed-p2-submit-basis'
import { originatingXenonDecisionMinute } from './xenon-signals'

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

interface SubmitFixtureOptions {
  readonly minute?: number
  readonly side?: 'LONG' | 'SHORT'
  readonly protocolDocument?: typeof candidateJevProtocolV60Document | typeof candidateJevProtocolV59Document
  readonly startClose?: number
  readonly endClose?: number
  readonly obsBid?: number
  readonly obsAsk?: number
  readonly obsBidSize?: number
  readonly obsAskSize?: number
  readonly obsTradePrice?: number
  readonly barVolume?: number
  readonly atrRangeBps?: number
  readonly atrRangeBpsBySymbol?: Readonly<Record<string, number>>
  readonly symbolCloseOverrides?: Readonly<Record<string, { readonly startClose?: number; readonly endClose?: number }>>
  readonly symbolQuoteOverrides?: Readonly<
    Record<
      string,
      {
        readonly bidPrice: number
        readonly askPrice: number
        readonly bidSize?: number
        readonly askSize?: number
      }
    >
  >
  readonly heldPositions?: readonly HeldPositionSpec[]
  readonly xenonFilledSymbols?: readonly string[]
  readonly buyingPowerMicros?: string
  readonly barEventAtShiftNs?: (symbol: string, barMinute: number) => string | undefined
}

const makeSubmitFixture = (options: SubmitFixtureOptions = {}) => {
  const minute = options.minute ?? 60
  const side = options.side ?? 'LONG'
  const short = side === 'SHORT'
  const document = options.protocolDocument ?? candidateJevProtocolV60Document
  const origin = originatingXenonDecisionMinute(minute, 2, document) ?? minute
  const startClose = options.startClose ?? (short ? 100.2 : 100.0)
  const endClose = options.endClose ?? (short ? 100.0 : 100.2)
  const obsBid = options.obsBid ?? Number((endClose - 0.01).toFixed(4))
  const obsAsk = options.obsAsk ?? Number((endClose + 0.01).toFixed(4))
  const obsBidSize = options.obsBidSize ?? 5_000
  const obsAskSize = options.obsAskSize ?? 5_000
  const obsTradePrice = options.obsTradePrice ?? endClose
  const barVolume = options.barVolume ?? 50_000

  const { calendar, sessionDate } = streamingFixtureRequest()
  const open = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!.openAt
  const openMs = Date.parse(open)
  const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = basePortfolio.brokerState.account.accountId
  const equityMicros = PAPER_ACCOUNT_EQUITY_MICROS
  const buyingPowerMicros = options.buyingPowerMicros ?? PAPER_ACCOUNT_BP_MICROS

  const held = options.heldPositions ?? []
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

  const brokerStateBase = {
    ...basePortfolio.brokerState,
    account: {
      ...basePortfolio.brokerState.account,
      equityMicros,
      cashMicros: equityMicros,
      buyingPowerMicros,
      observedAt,
    },
    positions,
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
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      purpose: JevPurpose.Entry,
      brokerState,
      concurrentDisjointPositions: true,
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

  const rawBars = raw.bars.map((bar) => {
    const barMinute = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
    const symOv = options.symbolCloseOverrides?.[bar.symbol]
    const symStart = symOv?.startClose ?? startClose
    const symEnd = symOv?.endClose ?? endClose
    const span = Math.max(1, origin - (origin - 30))
    const frac = barMinute <= origin - 30 ? 0 : Math.min(1, Math.max(0, (barMinute - (origin - 30)) / span))
    const close = Number((symStart + (symEnd - symStart) * frac).toFixed(4))
    const openPx = close
    const high = Math.max(openPx, close) + 0.05
    const low = Math.min(openPx, close) - 0.05
    const shifted = options.barEventAtShiftNs?.(bar.symbol, barMinute)
    return {
      ...bar,
      eventAt: shifted ?? bar.eventAt,
      open: openPx,
      close,
      high,
      low,
      vwap: Number(((high + low) / 2).toFixed(4)),
      volume: barVolume,
    }
  })

  const rawQuotes = raw.quotes.map((quote) => {
    const qOv = options.symbolQuoteOverrides?.[quote.symbol]
    return {
      ...quote,
      bidPrice: qOv?.bidPrice ?? obsBid,
      askPrice: qOv?.askPrice ?? obsAsk,
      bidSize: qOv?.bidSize ?? obsBidSize,
      askSize: qOv?.askSize ?? obsAskSize,
    }
  })

  const rawTrades = raw.trades.map((trade) => ({
    ...trade,
    price: obsTradePrice,
  }))

  const { snapshot } = streamingFixtureFromRaw(
    {
      ...raw,
      bars: rawBars,
      quotes: rawQuotes,
      trades: rawTrades,
    },
    query,
  )

  const { xenonHistory: baseHistory, equityShortEligibility } = v59SessionFixture(
    query.candidateSymbols,
    accountId,
    observedAt,
    openMs,
    short,
    true,
  )
  const xenonHistory = baseHistory.map((day) => ({
    ...day,
    symbols: Object.fromEntries(
      Object.entries(day.symbols).map(([symbol, stats]) => [
        symbol,
        {
          ...stats,
          rangeBps: options.atrRangeBpsBySymbol?.[symbol] ?? options.atrRangeBps ?? stats.rangeBps,
        },
      ]),
    ),
  }))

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
        readonly eventAt?: string
        readonly ingestedAt?: string
      }
      readonly tradePriceFor?: (symbol: string) => number
      readonly tradeEventAtFor?: (symbol: string, endMs: number) => string
    },
  ): StrategyMarketSnapshot => {
    const pricingQuery = Result.getOrThrow(
      jevPricingQuery(draft, protocol, calendar, pricingAt, symbols, IntradaySnapshotPurpose.EntryPricing),
    )
    const endMs = Date.parse(pricingQuery.rangeEndAt)
    const quotes = symbols.map((symbol) => {
      const base = snapshot.latestQuotes[symbol]!
      const defaultEventAt = new Date(endMs).toISOString()
      const ov = overrides?.quoteFor?.(symbol, base)
      const eventAt = ov?.eventAt ?? defaultEventAt
      const ingestedAt = ov?.ingestedAt ?? eventAt
      return {
        ...base,
        eventAt,
        ingestedAt,
        bidPrice: ov?.bidPrice ?? obsBid,
        askPrice: ov?.askPrice ?? obsAsk,
        bidSize: ov?.bidSize ?? 5_000,
        askSize: ov?.askSize ?? 5_000,
      }
    })
    const trades = symbols.flatMap((symbol) => {
      const trade = snapshot.trades.find((entry) => entry.symbol === symbol)!
      const px = overrides?.tradePriceFor?.(symbol) ?? endClose
      const print = (offset: number, relativeMs: number, eventAtOverride?: string) => {
        const eventAt = eventAtOverride ?? new Date(endMs + relativeMs).toISOString()
        return { ...trade, sourceOffset: String(offset), eventAt, ingestedAt: eventAt, price: px }
      }
      return [print(1, -2_000), print(2, 100, overrides?.tradeEventAtFor?.(symbol, endMs))]
    })
    return streamingFixtureFromRaw({ bars: [], quotes, trades }, pricingQuery).snapshot
  }

  const makeBasisSnapshot = (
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
        readonly eventAt?: string
        readonly ingestedAt?: string
      }
      readonly tradePriceFor?: (symbol: string) => number
      readonly tradeEventAtFor?: (symbol: string, endMs: number) => string
    },
  ): StrategyMarketSnapshot => {
    const basisQuery = Result.getOrThrow(jevObservedP2BasisQuery(draft, protocol, calendar, pricingAt))
    const endMs = Date.parse(basisQuery.rangeEndAt)
    const basisSymbols = basisQuery.symbols ?? basisQuery.universe
    const quotes = basisSymbols.map((symbol) => {
      const base = snapshot.latestQuotes[symbol]!
      const qOv = options.symbolQuoteOverrides?.[symbol]
      const defaultEventAt = new Date(endMs).toISOString()
      const ov = overrides?.quoteFor?.(symbol, base)
      const eventAt = ov?.eventAt ?? defaultEventAt
      const ingestedAt = ov?.ingestedAt ?? eventAt
      return {
        ...base,
        eventAt,
        ingestedAt,
        bidPrice: ov?.bidPrice ?? qOv?.bidPrice ?? obsBid,
        askPrice: ov?.askPrice ?? qOv?.askPrice ?? obsAsk,
        bidSize: ov?.bidSize ?? qOv?.bidSize ?? obsBidSize,
        askSize: ov?.askSize ?? qOv?.askSize ?? obsAskSize,
      }
    })
    let tradeOffset = 1
    const trades = basisSymbols.flatMap((symbol) => {
      const trade = snapshot.trades.find((entry) => entry.symbol === symbol)!
      const px = overrides?.tradePriceFor?.(symbol) ?? endClose
      const print = (relativeMs: number, eventAtOverride?: string) => {
        const eventAt = eventAtOverride ?? new Date(endMs + relativeMs).toISOString()
        return { ...trade, sourceOffset: String(tradeOffset++), eventAt, ingestedAt: eventAt, price: px }
      }
      return [print(-2_000), print(100, overrides?.tradeEventAtFor?.(symbol, endMs))]
    })
    return streamingFixtureFromRaw({ bars: [], quotes, trades }, basisQuery).snapshot
  }

  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      protocol,
      snapshot,
      xenonHistory,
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
    makeBasisSnapshot,
    observation,
    owned,
    portfolio,
    protocol,
    draft,
    observedAt,
    openMs,
    calendar,
    sessionDate,
    protectionGroups: undefined,
    equityShortEligibility,
  }
}

const decideSingleLeg = async (
  fixture: ReturnType<typeof makeSubmitFixture>,
  featureFlags: BaynFeatureFlags = OBSERVED_ON_FLAGS,
  preferredSymbol?: string,
) => {
  const batch = await buildBatchResultForFixture(fixture, featureFlags, {
    responseFor: (symbol, req: V59XenonJevRequest) =>
      makeV59Response(req, preferredSymbol === undefined || symbol === preferredSymbol ? HIGH_QUALITY : BASE_QUALITY),
  })
  expect(batch.calledSymbols.length).toBeGreaterThan(0)
  const evidence = Result.getOrThrow(prepareJevDecisionEvidence(batch.prepared, batch.batchResult, batch.decidedAt))
  const target = Result.getOrThrow(decideJevEntry(evidence, { featureFlags }))
  expect(target.selectedSymbols.length).toBeGreaterThan(0)
  return { batch, evidence, target }
}

const withIsoNanos = (iso: string, nanos: number): string => {
  const suffix = String(nanos).padStart(9, '0')
  return iso.replace(/\.\d+Z$/, `.${suffix}Z`)
}

const expectNoEligibleRejection = (result: ReturnType<typeof compileJevEntry>, substring?: string) => {
  expect(Result.isFailure(result)).toBe(true)
  if (Result.isFailure(result)) {
    expect(result.failure).toBeInstanceOf(JevAwaitingEvidence)
    if (result.failure instanceof JevAwaitingEvidence) {
      expect(result.failure.readiness).toBe(DecisionReadinessReason.NoEligibleCandidate)
      if (substring !== undefined) expect(result.failure.message.toLowerCase()).toContain(substring.toLowerCase())
    }
  }
}

const expectStaleRejection = (result: ReturnType<typeof compileJevEntry>) => {
  expect(Result.isFailure(result)).toBe(true)
  if (Result.isFailure(result)) {
    expect(result.failure).toBeInstanceOf(JevAwaitingEvidence)
    if (result.failure instanceof JevAwaitingEvidence) {
      expect(result.failure.readiness).toBe(DecisionReadinessReason.SnapshotStale)
    }
  }
}

describe('V60 observed P2 submit-snapshot economics preservation', () => {
  test('bound V60 and Jev behavior identities remain unchanged', () => {
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')
    expect(jevBehaviorHash).toBe('76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67')
  })

  test('rejects execution-side TOB collapse below $5,000 for both LONG and SHORT on real EntryPricing snapshots', async () => {
    for (const side of ['LONG', 'SHORT'] as const) {
      const fixture = makeSubmitFixture({
        minute: 60,
        side,
        buyingPowerMicros: side === 'SHORT' ? '160000000' : '110000000',
      })
      const { target } = await decideSingleLeg(fixture, OBSERVED_ON_FLAGS)
      const quoteOv = {
        quoteFor: () =>
          side === 'LONG'
            ? { bidPrice: 100.19, askPrice: 100.21, bidSize: 5_000, askSize: 40 } // $4,008.40 < $5,000
            : { bidPrice: 99.99, askPrice: 100.01, bidSize: 40, askSize: 5_000 }, // $3,999.60 < $5,000
      }
      const pricing = fixture.makePricingSnapshot(target.selectedSymbols, target.decidedAt, quoteOv)
      const basisSnapshot = fixture.makeBasisSnapshot(target.decidedAt, {
        quoteFor: (symbol) => (target.selectedSymbols.includes(symbol) ? quoteOv.quoteFor() : {}),
      })
      expect(pricing.bars).toEqual([])
      expectNoEligibleRejection(
        compileJevEntry(target, fixture.snapshot, pricing, { featureFlags: OBSERVED_ON_FLAGS, basisSnapshot }),
        'liquidity',
      )
    }
  })

  test('rejects net return falling below 10bp after 2x spread on tight 4bp quotes for LONG and SHORT', async () => {
    for (const side of ['LONG', 'SHORT'] as const) {
      const short = side === 'SHORT'
      const startClose = short ? 100.16 : 100.0
      const endClose = short ? 100.0 : 100.16
      const fixture = makeSubmitFixture({
        minute: 60,
        side,
        startClose,
        endClose,
        obsBid: Number((endClose - 0.01).toFixed(2)), // 2bp spread: net = 16 - 4 = 12bp >= 10bp
        obsAsk: Number((endClose + 0.01).toFixed(2)),
        buyingPowerMicros: short ? '160000000' : '110000000',
      })
      const { target } = await decideSingleLeg(fixture, OBSERVED_ON_FLAGS)
      const quoteOv = {
        quoteFor: () => ({
          bidPrice: Number((endClose - 0.02).toFixed(2)), // 4bp spread: net = 16 - 8 = 8bp < 10bp
          askPrice: Number((endClose + 0.02).toFixed(2)),
          bidSize: 5_000,
          askSize: 5_000,
        }),
      }
      const pricing = fixture.makePricingSnapshot(target.selectedSymbols, target.decidedAt, quoteOv)
      const basisSnapshot = fixture.makeBasisSnapshot(target.decidedAt, {
        quoteFor: (symbol) => (target.selectedSymbols.includes(symbol) ? quoteOv.quoteFor() : {}),
      })
      expectNoEligibleRejection(
        compileJevEntry(target, fixture.snapshot, pricing, { featureFlags: OBSERVED_ON_FLAGS, basisSnapshot }),
        'net',
      )
    }
  })

  test('rejects vol-normalized net return falling below 0.05 when net return stays above 10bp', async () => {
    // atrBps = 320, retBps = +22bp: obs 2bp -> net 18bp (0.05625 >= 0.05); submit 4bp -> net 14bp (0.04375 < 0.05).
    const fixture = makeSubmitFixture({
      minute: 60,
      side: 'LONG',
      startClose: 100.0,
      endClose: 100.22,
      obsBid: 100.21,
      obsAsk: 100.23,
      atrRangeBps: 320,
      buyingPowerMicros: '110000000',
    })
    const { target } = await decideSingleLeg(fixture, OBSERVED_ON_FLAGS)
    const quoteOv = {
      quoteFor: () => ({ bidPrice: 100.2, askPrice: 100.24, bidSize: 5_000, askSize: 5_000 }),
    }
    const pricing = fixture.makePricingSnapshot(target.selectedSymbols, target.decidedAt, quoteOv)
    const basisSnapshot = fixture.makeBasisSnapshot(target.decidedAt, {
      quoteFor: (symbol) => (target.selectedSymbols.includes(symbol) ? quoteOv.quoteFor() : {}),
    })
    expectNoEligibleRejection(
      compileJevEntry(target, fixture.snapshot, pricing, { featureFlags: OBSERVED_ON_FLAGS, basisSnapshot }),
      'vol',
    )
  })

  test('rejects observed spread blowout above 25bp even when active-tape trade anchoring recovers the quote', async () => {
    const fixture = makeSubmitFixture({
      minute: 60,
      side: 'LONG',
      startClose: 100.0,
      endClose: 100.6, // +60bp so even 40bp spread would otherwise keep net negative or marginal
      obsBid: 100.59,
      obsAsk: 100.61,
      buyingPowerMicros: '110000000',
    })
    const { target } = await decideSingleLeg(fixture, OBSERVED_ON_FLAGS)
    // 40bp spread on mega-cap with fresh trade right at endClose passes trade-anchored recovery & drift
    const quoteOv = {
      quoteFor: () => ({ bidPrice: 100.4, askPrice: 100.8, bidSize: 5_000, askSize: 5_000 }),
      tradePriceFor: () => 100.6,
    }
    const pricing = fixture.makePricingSnapshot(target.selectedSymbols, target.decidedAt, quoteOv)
    const basisSnapshot = fixture.makeBasisSnapshot(target.decidedAt, {
      quoteFor: (symbol) => (target.selectedSymbols.includes(symbol) ? quoteOv.quoteFor() : {}),
      tradePriceFor: () => 100.6,
    })
    expectNoEligibleRejection(
      compileJevEntry(target, fixture.snapshot, pricing, { featureFlags: OBSERVED_ON_FLAGS, basisSnapshot }),
      'spread',
    )
  })

  test('rejects quote-to-bar absolute drift above 35bp even when post-observation chase is within 10bp', async () => {
    for (const side of ['LONG', 'SHORT'] as const) {
      const short = side === 'SHORT'
      const startClose = short ? 100.3 : 100.0
      const endClose = short ? 100.0 : 100.3
      const obsMid = short ? 99.7 : 100.6 // +-30bp <= 35bp
      // Keep the entry touch inside the trade-anchored limit so the submit check runs.
      const obsTrade = short ? 99.76 : 100.54 // +-24bp <= 25bp trade-to-bar cap
      const submitMid = short ? 99.62 : 100.68 // +-38bp > 35bp, only ~8bp chase from obs
      const submitTrade = obsTrade
      const fixture = makeSubmitFixture({
        minute: 60,
        side,
        startClose,
        endClose,
        obsBid: Number((obsMid - 0.01).toFixed(2)),
        obsAsk: Number((obsMid + 0.01).toFixed(2)),
        obsTradePrice: obsTrade,
        buyingPowerMicros: short ? '160000000' : '110000000',
      })
      const { target } = await decideSingleLeg(fixture, OBSERVED_ON_FLAGS)
      const quoteOv = {
        quoteFor: () => ({
          bidPrice: Number((submitMid - 0.01).toFixed(2)),
          askPrice: Number((submitMid + 0.01).toFixed(2)),
          bidSize: 5_000,
          askSize: 5_000,
        }),
        tradePriceFor: () => submitTrade,
      }
      const pricing = fixture.makePricingSnapshot(target.selectedSymbols, target.decidedAt, quoteOv)
      const basisSnapshot = fixture.makeBasisSnapshot(target.decidedAt, {
        quoteFor: (symbol) => (target.selectedSymbols.includes(symbol) ? quoteOv.quoteFor() : {}),
        tradePriceFor: () => submitTrade,
      })
      expectNoEligibleRejection(
        compileJevEntry(target, fixture.snapshot, pricing, { featureFlags: OBSERVED_ON_FLAGS, basisSnapshot }),
        'quote-to-bar drift exceeds 35bp',
      )
    }
  })

  test('rejects adverse quote-to-bar drift below -10bp on a 16-25bp spread where evidence drift uses trade fallback', async () => {
    // 20bp spread (>15bp tight cap in evidence drift, <=25bp observed spread cap).
    // Fresh trade sits at endClose 100.60, but live midpoint sits at 100.48 (-11.93bp < -10bp).
    const fixture = makeSubmitFixture({
      minute: 60,
      side: 'LONG',
      startClose: 100.0,
      endClose: 100.6,
      obsBid: 100.59,
      obsAsk: 100.61,
      buyingPowerMicros: '110000000',
    })
    const { target } = await decideSingleLeg(fixture, OBSERVED_ON_FLAGS)
    const quoteOv = {
      quoteFor: () => ({ bidPrice: 100.38, askPrice: 100.58, bidSize: 5_000, askSize: 5_000 }), // mid 100.48 = -11.93bp, spread 19.9bp
      tradePriceFor: () => 100.6,
    }
    const pricing = fixture.makePricingSnapshot(target.selectedSymbols, target.decidedAt, quoteOv)
    const basisSnapshot = fixture.makeBasisSnapshot(target.decidedAt, {
      quoteFor: (symbol) => (target.selectedSymbols.includes(symbol) ? quoteOv.quoteFor() : {}),
      tradePriceFor: () => 100.6,
    })
    expectNoEligibleRejection(
      compileJevEntry(target, fixture.snapshot, pricing, { featureFlags: OBSERVED_ON_FLAGS, basisSnapshot }),
      'adverse',
    )
  })

  test('evaluateObservedP2SubmitBasis rejects candidateExclusions on pricing and basis snapshots', async () => {
    const fixture = makeSubmitFixture({
      minute: 60,
      side: 'LONG',
      buyingPowerMicros: '110000000',
    })
    const { target } = await decideSingleLeg(fixture, OBSERVED_ON_FLAGS)
    const symbol = target.selectedSymbols[0]!
    const basePricing = fixture.makePricingSnapshot(target.selectedSymbols, target.decidedAt)
    const baseBasis = fixture.makeBasisSnapshot(target.decidedAt)

    const pricingExcluded = evaluateObservedP2SubmitBasis({
      decision: target,
      symbol,
      side: 'LONG',
      protocol: fixture.protocol,
      decisionSnapshot: fixture.snapshot,
      pricingSnapshot: {
        ...basePricing,
        manifest: {
          ...basePricing.manifest,
          candidateExclusions: [{ symbol, reason: 'freshness', message: 'excluded on pricing snapshot' }],
        },
      } as StrategyMarketSnapshot,
      basisSnapshot: baseBasis,
      featureFlags: OBSERVED_ON_FLAGS,
    })
    expect(pricingExcluded.admitted).toBe(false)
    if (!pricingExcluded.admitted) {
      expect(pricingExcluded.category).toBe('ineligible')
      expect(pricingExcluded.kind).toBe('EXCLUDED_CANDIDATE')
    }

    const basisStale = evaluateObservedP2SubmitBasis({
      decision: target,
      symbol,
      side: 'LONG',
      protocol: fixture.protocol,
      decisionSnapshot: fixture.snapshot,
      pricingSnapshot: basePricing,
      basisSnapshot: {
        ...baseBasis,
        manifest: {
          ...baseBasis.manifest,
          candidateExclusions: [{ symbol, reason: 'freshness', message: 'stale on basis snapshot' }],
        },
      } as StrategyMarketSnapshot,
      featureFlags: OBSERVED_ON_FLAGS,
    })
    expect(basisStale.admitted).toBe(false)
    if (!basisStale.admitted) {
      expect(basisStale.category).toBe('stale')
      expect(basisStale.kind).toBe('STALE_OR_NON_CAUSAL_QUOTE')
    }

    const basisExcluded = evaluateObservedP2SubmitBasis({
      decision: target,
      symbol,
      side: 'LONG',
      protocol: fixture.protocol,
      decisionSnapshot: fixture.snapshot,
      pricingSnapshot: basePricing,
      basisSnapshot: {
        ...baseBasis,
        manifest: {
          ...baseBasis.manifest,
          candidateExclusions: [{ symbol, reason: 'not-ready', message: 'excluded on basis snapshot' }],
        },
      } as StrategyMarketSnapshot,
      featureFlags: OBSERVED_ON_FLAGS,
    })
    expect(basisExcluded.admitted).toBe(false)
    if (!basisExcluded.admitted) {
      expect(basisExcluded.category).toBe('ineligible')
      expect(basisExcluded.kind).toBe('EXCLUDED_CANDIDATE')
    }
  })

  test('allows healthy quote changes across LONG/SHORT, 1x/3x, originating/grace without requiring still-top-k', async () => {
    for (const [label, flags] of [
      ['1x', OBSERVED_ON_FLAGS],
      ['3x', OBSERVED_TRIPLE_RISK_FLAGS],
    ] as const) {
      for (const side of ['LONG', 'SHORT'] as const) {
        const short = side === 'SHORT'
        for (const minute of [60, 62] as const) {
          const startClose = short ? 100.35 : 100.0
          const endClose = short ? 100.0 : 100.35
          const fixture = makeSubmitFixture({
            minute,
            side,
            startClose,
            endClose,
            obsBid: Number((endClose - 0.01).toFixed(2)),
            obsAsk: Number((endClose + 0.01).toFixed(2)),
            buyingPowerMicros: short ? '160000000' : '110000000',
          })
          const { target } = await decideSingleLeg(fixture, flags)
          const quoteOv = {
            // Healthy widening 2bp -> 4bp: net = 35 - 8 = 27bp >= 10bp, depth OK, drift 0bp
            quoteFor: () => ({
              bidPrice: Number((endClose - 0.02).toFixed(2)),
              askPrice: Number((endClose + 0.02).toFixed(2)),
              bidSize: 5_000,
              askSize: 5_000,
            }),
          }
          const pricing = fixture.makePricingSnapshot(target.selectedSymbols, target.decidedAt, quoteOv)
          const basisSnapshot = fixture.makeBasisSnapshot(target.decidedAt, {
            // Apply the same market-wide widening in the all-tied fixture so this test isolates
            // leg economics rather than peer eviction (tested in v60-observed-p2-submit-basis.test.ts).
            quoteFor: () => quoteOv.quoteFor(),
          })
          const compiled = compileJevEntry(target, fixture.snapshot, pricing, { featureFlags: flags, basisSnapshot })
          expect(Result.isSuccess(compiled), `${label} ${side} m${minute}`).toBe(true)

          // Healthy 8bp active-tape spread where net = 35 - 16 = 19bp >= 10bp
          const recoveredOv = {
            quoteFor: () => ({
              bidPrice: Number((endClose - 0.04).toFixed(2)),
              askPrice: Number((endClose + 0.04).toFixed(2)),
              bidSize: 5_000,
              askSize: 5_000,
            }),
            tradePriceFor: () => endClose,
          }
          const recovered = fixture.makePricingSnapshot(target.selectedSymbols, target.decidedAt, recoveredOv)
          const recoveredBasis = fixture.makeBasisSnapshot(target.decidedAt, {
            quoteFor: () => recoveredOv.quoteFor(),
            tradePriceFor: () => endClose,
          })
          const compiledRecovered = compileJevEntry(target, fixture.snapshot, recovered, {
            featureFlags: flags,
            basisSnapshot: recoveredBasis,
          })
          expect(Result.isSuccess(compiledRecovered), `${label} ${side} m${minute} recovered 8bp`).toBe(true)
        }
      }
    }
  })

  test('enforces full nanosecond precision for quote freshness, causality, and originating bar boundaries', async () => {
    const fixture = makeSubmitFixture({ minute: 60, side: 'LONG', buyingPowerMicros: '110000000' })
    const { target } = await decideSingleLeg(fixture, OBSERVED_ON_FLAGS)
    const pricingAtMs = Date.parse(target.decidedAt)
    const pricingAtIso = new Date(pricingAtMs).toISOString()
    const maxAgeMs = fixture.protocol.maximumQuoteAgeMs
    const sym = target.selectedSymbols[0]!
    const basePricing = fixture.makePricingSnapshot(target.selectedSymbols, pricingAtIso)
    const baseBasis = fixture.makeBasisSnapshot(pricingAtIso)
    const patchQuoteTimes = (
      snap: StrategyMarketSnapshot,
      eventAt: string,
      ingestedAt: string,
    ): StrategyMarketSnapshot => ({
      ...snap,
      quotes: snap.quotes.map((quote) => (quote.symbol === sym ? { ...quote, eventAt, ingestedAt } : quote)),
      latestQuotes: {
        ...snap.latestQuotes,
        [sym]: { ...snap.latestQuotes[sym]!, eventAt, ingestedAt },
      },
    })
    const withQuoteTimes = (eventAt: string, ingestedAt: string) => ({
      pricing: patchQuoteTimes(basePricing, eventAt, ingestedAt),
      basisSnapshot: patchQuoteTimes(baseBasis, eventAt, ingestedAt),
    })

    // 1ns after observedAt -> SnapshotStale
    const futureQuoteAt = withIsoNanos(pricingAtIso, (pricingAtMs % 1_000) * 1_000_000 + 1)
    const futureCase = withQuoteTimes(futureQuoteAt, futureQuoteAt)
    expectStaleRejection(
      compileJevEntry(target, fixture.snapshot, futureCase.pricing, {
        featureFlags: OBSERVED_ON_FLAGS,
        basisSnapshot: futureCase.basisSnapshot,
      }),
    )

    // 1ns older than maximumQuoteAgeMs -> SnapshotStale
    const staleBase = new Date(pricingAtMs - maxAgeMs).toISOString()
    const staleBy1Ns = withIsoNanos(
      new Date(pricingAtMs - maxAgeMs - 1).toISOString(),
      ((pricingAtMs - maxAgeMs - 1) % 1_000) * 1_000_000 + 999_999,
    )
    const staleCase = withQuoteTimes(staleBy1Ns, pricingAtIso)
    expectStaleRejection(
      compileJevEntry(target, fixture.snapshot, staleCase.pricing, {
        featureFlags: OBSERVED_ON_FLAGS,
        basisSnapshot: staleCase.basisSnapshot,
      }),
    )

    // ingestedAt 1ns after observedAt -> SnapshotStale
    const futureIngestCase = withQuoteTimes(pricingAtIso, futureQuoteAt)
    expectStaleRejection(
      compileJevEntry(target, fixture.snapshot, futureIngestCase.pricing, {
        featureFlags: OBSERVED_ON_FLAGS,
        basisSnapshot: futureIngestCase.basisSnapshot,
      }),
    )

    // ingestedAt 1ns before eventAt -> SnapshotStale
    const oneNsBeforeEvent = withIsoNanos(
      new Date(pricingAtMs - 1).toISOString(),
      ((pricingAtMs - 1) % 1_000) * 1_000_000 + 999_999,
    )
    const beforeEventIngestCase = withQuoteTimes(pricingAtIso, oneNsBeforeEvent)
    expectStaleRejection(
      compileJevEntry(target, fixture.snapshot, beforeEventIngestCase.pricing, {
        featureFlags: OBSERVED_ON_FLAGS,
        basisSnapshot: beforeEventIngestCase.basisSnapshot,
      }),
    )

    // Exact boundary (cutoffNanos - eventNanos === maxAgeNanos) -> PASS
    const exactCase = withQuoteTimes(staleBase, pricingAtIso)
    expect(
      Result.isSuccess(
        compileJevEntry(target, fixture.snapshot, exactCase.pricing, {
          featureFlags: OBSERVED_ON_FLAGS,
          basisSnapshot: exactCase.basisSnapshot,
        }),
      ),
    ).toBe(true)

    // pricingSnapshot.manifest.observedAt before decisionSnapshot.manifest.observedAt -> JevContractError
    const beforeObsMs = Date.parse(fixture.snapshot.manifest.observedAt) - 1
    const beforeObsIso = new Date(beforeObsMs).toISOString()
    const nonCausalPricing = {
      ...basePricing,
      manifest: { ...basePricing.manifest, observedAt: beforeObsIso },
    } as StrategyMarketSnapshot
    const nonCausalBasis = {
      ...baseBasis,
      manifest: { ...baseBasis.manifest, observedAt: beforeObsIso },
    } as StrategyMarketSnapshot
    const nonCausalResult = compileJevEntry(target, fixture.snapshot, nonCausalPricing, {
      featureFlags: OBSERVED_ON_FLAGS,
      basisSnapshot: nonCausalBasis,
    })
    expect(Result.isFailure(nonCausalResult)).toBe(true)
    if (Result.isFailure(nonCausalResult)) {
      expect(nonCausalResult.failure).toBeInstanceOf(JevContractError)
    }

    // Originating bar shifted by 1ns off exact minute boundary -> JevContractError
    const shiftedSnapshot: StrategyMarketSnapshot = {
      ...fixture.snapshot,
      bars: fixture.snapshot.bars.map((bar) =>
        bar.symbol === sym && Date.parse(bar.eventAt) === fixture.openMs + 60 * 60_000
          ? { ...bar, eventAt: withIsoNanos(bar.eventAt, 1) }
          : bar,
      ),
    }
    const shiftedResult = compileJevEntry(target, shiftedSnapshot, basePricing, {
      featureFlags: OBSERVED_ON_FLAGS,
      basisSnapshot: baseBasis,
    })
    expect(Result.isFailure(shiftedResult)).toBe(true)
    if (Result.isFailure(shiftedResult)) {
      expect(shiftedResult.failure).toBeInstanceOf(JevContractError)
    }
  })

  test('does not affect V60 observedRanking=false, V59 PAPER, or V60 opening sleeves', async () => {
    // 1. V60 with xenonObservedRanking=false
    const v60OffFixture = makeSubmitFixture({ minute: 60, side: 'LONG', buyingPowerMicros: '110000000' })
    const { target: v60OffTarget } = await decideSingleLeg(v60OffFixture, OBSERVED_OFF_FLAGS)
    const thinPricingOff = v60OffFixture.makePricingSnapshot(v60OffTarget.selectedSymbols, v60OffTarget.decidedAt, {
      quoteFor: () => ({ bidPrice: 100.19, askPrice: 100.21, bidSize: 5_000, askSize: 40 }),
    })
    expect(
      Result.isSuccess(
        compileJevEntry(v60OffTarget, v60OffFixture.snapshot, thinPricingOff, { featureFlags: OBSERVED_OFF_FLAGS }),
      ),
    ).toBe(true)

    // 2. V59 PAPER
    const v59Fixture = makeSubmitFixture({
      minute: 60,
      side: 'LONG',
      protocolDocument: candidateJevProtocolV59Document,
      buyingPowerMicros: '110000000',
    })
    const { target: v59Target } = await decideSingleLeg(v59Fixture, OBSERVED_OFF_FLAGS)
    const thinPricingV59 = v59Fixture.makePricingSnapshot(v59Target.selectedSymbols, v59Target.decidedAt, {
      quoteFor: () => ({ bidPrice: 100.19, askPrice: 100.21, bidSize: 5_000, askSize: 40 }),
    })
    expect(Result.isSuccess(compileJevEntry(v59Target, v59Fixture.snapshot, thinPricingV59))).toBe(true)

    // 3. V60 opening sleeve (minute 1) with xenonObservedRanking=true
    const openingFixture = makeScaleFixture({ minute: 1, shortAllowed: true })
    const openingBatch = await buildBatchResultForFixture(openingFixture, OBSERVED_ON_FLAGS)
    const openingEvidence = Result.getOrThrow(
      prepareJevDecisionEvidence(openingBatch.prepared, openingBatch.batchResult, openingBatch.decidedAt),
    )
    const openingTarget = Result.getOrThrow(decideJevEntry(openingEvidence, { featureFlags: OBSERVED_ON_FLAGS }))
    if (openingTarget.selectedSymbols.length > 0) {
      const openingPricing = openingFixture.makePricingSnapshot(openingTarget.selectedSymbols, openingTarget.decidedAt)
      expect(
        Result.isSuccess(
          compileJevEntry(openingTarget, openingFixture.snapshot, openingPricing, { featureFlags: OBSERVED_ON_FLAGS }),
        ),
      ).toBe(true)
    }
  })

  test('end-to-end preflight to persisted decision cold replay succeeds when healthy and blocks when deteriorated (flat and held)', async () => {
    for (const mode of ['flat', 'held'] as const) {
      const heldPositions: readonly HeldPositionSpec[] =
        mode === 'held'
          ? [
              {
                symbol: 'AAPL',
                quantityAtoms: (10n * quantityScale).toString(),
                marketPriceMicros: '100200000',
                stopPriceMicros: '98700000',
                stopLimitPriceMicros: '98200000',
                profitLimitPriceMicros: '104000000',
              },
            ]
          : []
      const fixture =
        mode === 'held'
          ? makeScaleFixture({
              minute: 62,
              shortAllowed: false,
              initialHalfSpreadUsd: 0.01,
              heldPositions,
              xenonFilledSymbols: ['AAPL'],
              buyingPowerMicros: PAPER_ACCOUNT_BP_MICROS,
            })
          : makeSubmitFixture({
              minute: 60,
              side: 'LONG',
              startClose: 100.0,
              endClose: 100.3,
              obsBid: 100.29,
              obsAsk: 100.31,
              buyingPowerMicros: PAPER_ACCOUNT_BP_MICROS,
            })
      const endClose = mode === 'held' ? 100.2 : 100.3
      const shortEligibility = fixture.observation.payload.equityShortEligibility ?? {}

      // Preflight observation loader
      const loaded = await Effect.runPromise(
        loadNativeEntryObservation(
          {
            cycleId: fixture.draft.identity.cycleId,
            authorityGenerationHash: fixture.observation.payload.authorityGenerationHash,
            protocol: fixture.protocol,
            portfolio: fixture.portfolio,
            xenonHistory: fixture.observation.payload.xenonHistory!,
            ...(mode === 'held' ? { xenonFilledSymbols: ['AAPL'] } : {}),
          },
          fixture.snapshot.manifest.rangeEndAt,
          Effect.succeed(fixture.snapshot),
          (symbols) =>
            Effect.succeed(
              Object.fromEntries(
                symbols.filter((sym) => sym in shortEligibility).map((sym) => [sym, shortEligibility[sym]!]),
              ),
            ),
          { calendar: fixture.calendar, sessionDate: fixture.sessionDate },
          { featureFlags: OBSERVED_ON_FLAGS },
        ).pipe(
          Effect.provideService(CandidateObservationStore, {
            record: () => Effect.void,
            latestJevWindowEnd: () => Effect.succeed(Option.none()),
          }),
        ),
      )
      expect(loaded.snapshot.manifest.rangeEndAt).toBe(fixture.snapshot.manifest.rangeEndAt)

      const batch = await buildBatchResultForFixture(fixture, OBSERVED_ON_FLAGS, {
        responseFor: (_symbol, req: V59XenonJevRequest) => makeV59Response(req, HIGH_QUALITY),
      })
      expect(batch.calledSymbols.length).toBeGreaterThan(0)
      const evidence = Result.getOrThrow(prepareJevDecisionEvidence(batch.prepared, batch.batchResult, batch.decidedAt))
      const target = Result.getOrThrow(decideJevEntry(evidence, { featureFlags: OBSERVED_ON_FLAGS }))
      expect(target.selectedSymbols.length).toBeGreaterThan(0)
      const symbol = target.selectedSymbols[0]!
      const coldTarget = withVerifiedJevTargetCapture(() =>
        Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(JSON.parse(JSON.stringify(target))),
      )
      const replayedTarget = Result.getOrThrow(coldTarget.result)

      const makeQuoteOverridePricing = (
        bidPrice: number,
        askPrice: number,
        bidSize: number,
        askSize: number,
        matchPeers = false,
      ) => {
        const pricingQuery = Result.getOrThrow(
          jevPricingQuery(
            fixture.draft,
            fixture.protocol,
            fixture.calendar,
            replayedTarget.decidedAt,
            [symbol],
            IntradaySnapshotPurpose.EntryPricing,
          ),
        )
        const endMs = Date.parse(pricingQuery.rangeEndAt)
        const baseQuote = fixture.snapshot.latestQuotes[symbol]!
        const baseTrade = fixture.snapshot.trades.find((entry) => entry.symbol === symbol)!
        const eventAt = new Date(endMs).toISOString()
        const quotes = [{ ...baseQuote, eventAt, ingestedAt: eventAt, bidPrice, askPrice, bidSize, askSize }]
        const trades = [
          {
            ...baseTrade,
            sourceOffset: '1',
            eventAt: new Date(endMs - 2_000).toISOString(),
            ingestedAt: new Date(endMs - 2_000).toISOString(),
            price: endClose,
          },
          {
            ...baseTrade,
            sourceOffset: '2',
            eventAt: new Date(endMs + 100).toISOString(),
            ingestedAt: new Date(endMs + 100).toISOString(),
            price: endClose,
          },
        ]
        const pricing = streamingFixtureFromRaw({ bars: [], quotes, trades }, pricingQuery).snapshot
        const basisQuery = Result.getOrThrow(
          jevObservedP2BasisQuery(fixture.draft, fixture.protocol, fixture.calendar, replayedTarget.decidedAt),
        )
        const basisSymbols = basisQuery.symbols ?? basisQuery.universe
        const basisQuotes = basisSymbols.map((s) => {
          const base = fixture.snapshot.latestQuotes[s]!
          if (s === symbol || matchPeers)
            return { ...base, eventAt, ingestedAt: eventAt, bidPrice, askPrice, bidSize, askSize }
          return { ...base, eventAt, ingestedAt: eventAt }
        })
        let tradeOffset = 1
        const basisTrades = basisSymbols.flatMap((s) => {
          const trade = fixture.snapshot.trades.find((entry) => entry.symbol === s)!
          const print = (relativeMs: number) => {
            const tradeEventAt = new Date(endMs + relativeMs).toISOString()
            return {
              ...trade,
              sourceOffset: String(tradeOffset++),
              eventAt: tradeEventAt,
              ingestedAt: tradeEventAt,
              price: endClose,
            }
          }
          return [print(-2_000), print(100)]
        })
        const basisSnapshot = streamingFixtureFromRaw(
          { bars: [], quotes: basisQuotes, trades: basisTrades },
          basisQuery,
        ).snapshot
        return { pricing, basisSnapshot }
      }

      // Healthy submit -> dispatches and cold-replays
      const healthy = makeQuoteOverridePricing(
        Number((endClose - 0.02).toFixed(2)),
        Number((endClose + 0.02).toFixed(2)),
        5_000,
        5_000,
        true,
      )
      const compiled = Result.getOrThrow(
        compileJevEntry(replayedTarget, loaded.snapshot, healthy.pricing, {
          featureFlags: OBSERVED_ON_FLAGS,
          basisSnapshot: healthy.basisSnapshot,
        }),
      )
      const doc = await buildAndDecodeExecutionDoc(fixture, compiled)
      expect(doc.dispatchable).toBe(true)
      expect(doc.targetPlan.intentTargets.length).toBeGreaterThan(0)
      expect(doc.deltaRisk.length).toBe(doc.targetPlan.intentTargets.length)
      expect(doc.deltaRisk.every((r) => r.evaluation.decision.outcome === RiskOutcome.Approved)).toBe(true)
      const wire = JSON.parse(JSON.stringify(doc)) as unknown
      expect(Result.isSuccess(decodeRegisteredJevExecutionDecisionDocument(wire, fixture.protocol))).toBe(true)

      // Deteriorated submit (thin ask TOB) -> fails closed before execution doc creation
      const bad = makeQuoteOverridePricing(
        Number((endClose - 0.01).toFixed(2)),
        Number((endClose + 0.01).toFixed(2)),
        5_000,
        30,
      )
      expectNoEligibleRejection(
        compileJevEntry(replayedTarget, loaded.snapshot, bad.pricing, {
          featureFlags: OBSERVED_ON_FLAGS,
          basisSnapshot: bad.basisSnapshot,
        }),
        'liquidity',
      )
    }
  })

  test('computeObservedAtr10Bps and evaluateObservedP2LegEconomics enforce exact config boundaries', () => {
    expect(computeObservedAtr10Bps([180, 180, 180, 180, 180], 10)).toBeUndefined()
    expect(computeObservedAtr10Bps([180, 180, 180, 180, 180, 180, 180, 180, 180, 0], 10)).toBeUndefined()
    expect(computeObservedAtr10Bps([15, 15, 15, 15, 15, 15, 15, 15, 15, 15], 10)).toBeUndefined()
    expect(computeObservedAtr10Bps([100, 120, 140, 160, 180, 200, 220, 240, 260, 280], 10)).toBe(190)

    const quote = (bidPrice: number, askPrice: number, bidNotionalUsd = 10_000, askNotionalUsd = 10_000) => {
      const midPrice = 0.5 * (bidPrice + askPrice)
      return {
        bidPrice,
        askPrice,
        midPrice,
        spreadBps: ((askPrice - bidPrice) / midPrice) * 1e4,
        bidNotionalUsd,
        askNotionalUsd,
      }
    }

    // Exact 25bp spread (23.97 / 24.03) passes spread cap
    expect(
      evaluateObservedP2LegEconomics({
        symbol: 'AMD',
        side: 'LONG',
        startClose: 23.0,
        endClose: 24.0,
        quote: quote(23.97, 24.03),
        atrBps: 180,
      }).admitted,
    ).toBe(true)

    // Exact TOB boundary ($5,000 passes, $4,999.99 fails)
    expect(
      evaluateObservedP2LegEconomics({
        symbol: 'AMD',
        side: 'LONG',
        startClose: 100,
        endClose: 100.3,
        quote: quote(100.29, 100.31, 100, OBSERVED_P2_RANKING_CONFIG.minObservedSideTobUsd),
        atrBps: 180,
      }).admitted,
    ).toBe(true)
    const thinTob = evaluateObservedP2LegEconomics({
      symbol: 'AMD',
      side: 'LONG',
      startClose: 100,
      endClose: 100.3,
      quote: quote(100.29, 100.31, 100, OBSERVED_P2_RANKING_CONFIG.minObservedSideTobUsd - 0.01),
      atrBps: 180,
    })
    expect(thinTob.admitted).toBe(false)
    if (!thinTob.admitted) expect(thinTob.kind).toBe('SIDE_TOB_BELOW_MIN')
  })
})
