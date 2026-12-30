import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { OrderSide } from '../execution/contracts'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { regularEquitySessions } from '../market-hours'
import { quantityScale } from '../quantity'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { JevBatchPlanVersion } from './batch'
import { decideJevEntry, prepareJevDecisionEvidence } from './decision'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { decodeJevPortfolio, JevPurpose } from './portfolio'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document } from './protocol'
import { compileJevEntry, jevObservedP2BasisQuery, jevPricingQuery } from './runtime'
import type { SessionClosedRoundTrip } from './session-reentry-policy'
import {
  prepareJevTradingSignalBatch,
  resolveXenonV59LiveSignalOptions,
  type JevTradingSignalOptions,
} from './trading-signals'
import { v59SessionFixture } from './v59-xenon-cutover.test-support'
import { requestedCandidateSymbols, xenonTestSession } from './xenon-observed.test-support'
import {
  buildAndDecodeExecutionDoc,
  buildBatchResultForFixture,
  normalizedXenonHoldings,
  OBSERVED_OFF_FLAGS,
  OBSERVED_ON_FLAGS,
  OBSERVED_TRIPLE_RISK_FLAGS,
  PAPER_ACCOUNT_BP_MICROS,
  PAPER_ACCOUNT_EQUITY_MICROS,
  type HeldPositionSpec,
} from './xenon-risk.test-support'
import { evaluateXenonPlanWithFullBasket, originatingXenonDecisionMinute } from './xenon-signals'

// Disjoint 5bp pulses at odd steps preserve exact bar-0/bar-30 endpoints and return ranking.
// With 8 pulses: '++++++++' vs '+++++++-' has exact correlation 0.75 (>= 0.70 crowded floor);
// '++++++++' vs '+-+-+-+-' has exact correlation 0.0 (independent).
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

interface FundedPeerSpec {
  readonly retBps: number
  readonly signs?: string
}

interface FundedPeerFixtureOptions {
  readonly minute?: number
  readonly protocolDocument?: typeof candidateJevProtocolV60Document | typeof candidateJevProtocolV59Document
  readonly equityMicros?: string
  readonly cashMicros?: string
  readonly buyingPowerMicros?: string
  readonly shortAllowed?: boolean
  readonly specs?: Readonly<Record<string, FundedPeerSpec>>
  readonly defaultRetBps?: number
  readonly priceFor?: (symbol: string) => number
  readonly volumeFor?: (symbol: string) => number
  readonly bidSizeFor?: (symbol: string) => number
  readonly askSizeFor?: (symbol: string) => number
  readonly held?: readonly HeldPositionSpec[]
  readonly xenonFilledSymbols?: readonly string[]
  readonly skipBar?: (symbol: string, barMinute: number) => boolean
  readonly graceCloses?: Readonly<Record<string, number>>
  readonly spreadHalfFor?: (symbol: string, close: number) => number
}

const makeFundedPeersFixture = (options: FundedPeerFixtureOptions = {}) => {
  const minute = options.minute ?? 60
  const document = options.protocolDocument ?? candidateJevProtocolV60Document
  const origin = originatingXenonDecisionMinute(minute, 2, document) ?? minute
  const startMin = Math.max(0, origin - 30)
  const equityMicros = options.equityMicros ?? PAPER_ACCOUNT_EQUITY_MICROS
  const cashMicros = options.cashMicros ?? equityMicros
  const buyingPowerMicros = options.buyingPowerMicros ?? PAPER_ACCOUNT_BP_MICROS
  const shortAllowed = options.shortAllowed ?? true
  const defaultRetBps = options.defaultRetBps ?? 5
  const priceFor = options.priceFor ?? (() => 100)
  const volumeFor = options.volumeFor ?? (() => 50_000)
  const bidSizeFor = options.bidSizeFor ?? (() => 5_000)
  const askSizeFor = options.askSizeFor ?? (() => 5_000)
  const spreadHalfFor =
    options.spreadHalfFor ?? ((_symbol, close) => Math.max(0.01, Number((close * 0.0001).toFixed(2))))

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
    const spec = options.specs?.[symbol]
    const retBps = spec?.retBps ?? defaultRetBps
    const span = Math.max(1, origin - startMin)
    const step = Math.min(span, Math.max(0, barMinute - startMin))
    const frac = step / span
    const base = basePx * (1 + (retBps * frac) / 10_000)
    const pulse = spec?.signs === undefined || barMinute < startMin || barMinute > origin ? 0 : pulseBps(spec.signs, step)
    const px = Number((base + (basePx * pulse) / 10_000).toFixed(4))
    if (minute > origin && barMinute === minute && options.graceCloses?.[symbol] !== undefined) {
      return options.graceCloses[symbol]!
    }
    return px
  }

  const rawBars = raw.bars.flatMap((bar) => {
    const barMinute = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
    if (options.skipBar?.(bar.symbol, barMinute) === true) return []
    const close = closeAt(bar.symbol, barMinute)
    const openPx = Number((close * 0.9999).toFixed(4))
    const high = Number((Math.max(openPx, close) * 1.0005).toFixed(4))
    const low = Number((Math.min(openPx, close) * 0.9995).toFixed(4))
    return [
      {
        ...bar,
        open: openPx,
        close,
        high,
        low,
        vwap: close,
        volume: volumeFor(bar.symbol),
      },
    ]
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
      const px = closeAt(symbol, minute)
      const mk = (offset: number, relativeMs: number) => {
        const eventAt = new Date(endMs + relativeMs).toISOString()
        return { ...t, sourceOffset: String(offset), eventAt, ingestedAt: eventAt, price: px }
      }
      return [mk(1, -2_000), mk(2, 100)]
    })
    return streamingFixtureFromRaw({ ...raw, bars: [], quotes, trades }, pricingQuery).snapshot
  }

  const makeBasisSnapshot = (pricingAt: string) => {
    const basisQuery = Result.getOrThrow(jevObservedP2BasisQuery(draft, protocol, calendar, pricingAt))
    const endMs = Date.parse(basisQuery.rangeEndAt)
    const basisSymbols = basisQuery.symbols ?? basisQuery.universe
    const quotes = basisSymbols.map((symbol) => {
      const q = snapshot.latestQuotes[symbol]!
      const eventAt = new Date(endMs).toISOString()
      return { ...q, eventAt, ingestedAt: eventAt }
    })
    let tradeOffset = 1
    const trades = basisSymbols.flatMap((symbol) => {
      const t = snapshot.trades.find((entry) => entry.symbol === symbol)!
      const px = closeAt(symbol, minute)
      const mk = (relativeMs: number) => {
        const eventAt = new Date(endMs + relativeMs).toISOString()
        return { ...t, sourceOffset: String(tradeOffset++), eventAt, ingestedAt: eventAt, price: px }
      }
      return [mk(-2_000), mk(100)]
    })
    return streamingFixtureFromRaw({ ...raw, bars: [], quotes, trades }, basisQuery).snapshot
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
    makeBasisSnapshot,
  }
}

const prepareBatch = (
  fixture: ReturnType<typeof makeFundedPeersFixture>,
  featureFlags: NonNullable<JevTradingSignalOptions['featureFlags']>,
  extraOptions?: Omit<JevTradingSignalOptions, 'featureFlags'>,
) => {
  const expiresAt = new Date(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs).toISOString()
  return Result.getOrThrow(
    prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, {
      featureFlags,
      ...extraOptions,
    }),
  )
}

const fundSingleWinner = async (
  fixture: ReturnType<typeof makeFundedPeersFixture>,
  featureFlags: NonNullable<JevTradingSignalOptions['featureFlags']>,
  extraOptions?: Omit<JevTradingSignalOptions, 'featureFlags'>,
) => {
  const signalOptions = { featureFlags, ...extraOptions }
  const liveBatch = await buildBatchResultForFixture(fixture, featureFlags, { signalOptions })
  const evidence = Result.getOrThrow(
    prepareJevDecisionEvidence(liveBatch.prepared, liveBatch.batchResult, liveBatch.decidedAt),
  )
  const target = Result.getOrThrow(decideJevEntry(evidence, signalOptions))
  const pricing = fixture.makePricingSnapshot(target.selectedSymbols, target.decidedAt)
  const basisSnapshot = fixture.makeBasisSnapshot(target.decidedAt)
  const compiled = Result.getOrThrow(
    compileJevEntry(target, fixture.snapshot, pricing, { ...signalOptions, basisSnapshot }),
  )
  const doc = await buildAndDecodeExecutionDoc(fixture, compiled)
  return { calledSymbols: liveBatch.calledSymbols, target, compiled, doc }
}

const targetDollars = (target: { readonly side: OrderSide; readonly quantityAtoms: string; readonly limitPriceMicros?: string | null }, planPriceMicros: bigint) => {
  const qty = BigInt(target.quantityAtoms)
  const price = target.limitPriceMicros !== undefined && target.limitPriceMicros !== null ? BigInt(target.limitPriceMicros) : planPriceMicros
  return (qty * price) / quantityScale
}

describe('V60 unified funded P2 and peer-independence selection', () => {
  test('funded dependent LONG winner loses to fundable independent alternative in real planner', async () => {
    // NVDA (SEMI #1) and MSFT (MEGA #1) are crowded (r=0.75); QQQ (ETF #1) is independent (r=0.0).
    // AVGO (SEMI #2) is independent (r=0.0) of MSFT/QQQ and fundable.
    const fixture = makeFundedPeersFixture({
      minute: 60,
      shortAllowed: false,
      specs: {
        NVDA: { retBps: 140, signs: '++++++++' },
        AVGO: { retBps: 110, signs: '+-+-+-+-' },
        MSFT: { retBps: 130, signs: '+++++++-' },
        QQQ: { retBps: 45, signs: '++--++--' },
      },
    })

    const batch = prepareBatch(fixture, OBSERVED_TRIPLE_RISK_FLAGS)
    // Planner MUST replace crowded NVDA with independent fundable AVGO while keeping MSFT and QQQ.
    expect(requestedCandidateSymbols(batch.plan)).toEqual(['AVGO', 'MSFT', 'QQQ'])

    const { calledSymbols, target, doc } = await fundSingleWinner(fixture, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(calledSymbols).toEqual(['AVGO', 'MSFT', 'QQQ'])
    expect(target.selectedSymbols).toHaveLength(1)
    const winnerSym = target.selectedSymbols[0]!
    expect(['AVGO', 'MSFT', 'QQQ']).toContain(winnerSym)
    const plan = target.exitPolicy.plans[winnerSym]!
    const intent = doc.targetPlan.intentTargets.find((t) => t.symbol === winnerSym)!
    expect(intent.side).toBe(OrderSide.Buy)
    expect(BigInt(intent.quantityAtoms) / quantityScale).toBeGreaterThan(0n)
    const entryMicros = BigInt('maximumEntryPriceMicros' in plan.levels ? plan.levels.maximumEntryPriceMicros : plan.levels.minimumEntryPriceMicros)
    expect(targetDollars(intent, entryMicros)).toBeGreaterThan(0n)
  })

  test('held NVDA displaces crowded MSFT and QQQ in favor of fundable independent AMZN and IWM', async () => {
    const fixture = makeFundedPeersFixture({
      minute: 61,
      shortAllowed: false,
      held: [heldSpec('NVDA', 100n, { marketPriceMicros: '100000000', averageEntryPriceMicros: '100000000' })],
      xenonFilledSymbols: ['NVDA'],
      specs: {
        NVDA: { retBps: 150, signs: '++++++++' },
        MSFT: { retBps: 135, signs: '++++++..++' },
        AMZN: { retBps: 90, signs: '+-+-+-+-' },
        QQQ: { retBps: 50, signs: '++++++....++' },
        IWM: { retBps: 40, signs: '++--++--' },
      },
    })

    const batch = prepareBatch(fixture, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(requestedCandidateSymbols(batch.plan)).toEqual(['AMZN', 'IWM'])

    const { calledSymbols, target, doc } = await fundSingleWinner(fixture, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(calledSymbols).toEqual(['AMZN', 'IWM'])
    expect(target.selectedSymbols).toEqual(['AMZN'])
    const plan = target.exitPolicy.plans['AMZN']!
    const intent = doc.targetPlan.intentTargets.find((t) => t.symbol === 'AMZN')!
    expect(BigInt(intent.quantityAtoms) / quantityScale).toBeGreaterThan(0n)
    const entryMicros = BigInt('maximumEntryPriceMicros' in plan.levels ? plan.levels.maximumEntryPriceMicros : plan.levels.minimumEntryPriceMicros)
    expect(targetDollars(intent, entryMicros)).toBeGreaterThan(0n)
  })

  test('funded dependent SHORT winner loses to fundable independent SHORT with full collateral and liquidity checks', async () => {
    // Held SHORT MSFT (MEGACAP_TECH); NVDA SHORT #1 (SEMI) is crowded (r=0.75) with MSFT,
    // AVGO SHORT #2 (SEMI) is independent (r=0.0) and fundable.
    const fixture = makeFundedPeersFixture({
      minute: 61,
      shortAllowed: true,
      held: [heldSpec('MSFT', 100n, { short: true, marketPriceMicros: '100000000', averageEntryPriceMicros: '100000000' })],
      xenonFilledSymbols: ['MSFT'],
      defaultRetBps: -5,
      spreadHalfFor: (s) => (s === 'IWM' ? 0.02 : 0.01),
      specs: {
        MSFT: { retBps: -140, signs: '++++++++' },
        NVDA: { retBps: -130, signs: '+++++++-' },
        AVGO: { retBps: -100, signs: '+-+-+-+-' },
        QQQ: { retBps: -45, signs: '++--++--' },
      },
      volumeFor: () => 50_000,
      bidSizeFor: () => 5_000,
    })

    const batch = prepareBatch(fixture, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(requestedCandidateSymbols(batch.plan)).toEqual(['AVGO', 'QQQ'])

    const { calledSymbols, target, doc } = await fundSingleWinner(fixture, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(calledSymbols).toEqual(['AVGO', 'QQQ'])
    expect(target.selectedSymbols).toEqual(['AVGO'])
    const plan = target.exitPolicy.plans['AVGO']!
    expect('collateralMicros' in plan).toBe(true)
    if ('collateralMicros' in plan) {
      expect(BigInt(plan.collateralMicros)).toBeGreaterThan(0n)
      expect(BigInt(plan.saleNetProceedsMicros)).toBeGreaterThan(0n)
      expect(BigInt(plan.estimatedStopPnlMicros)).toBeLessThan(0n)
    }
    const intent = doc.targetPlan.intentTargets.find((t) => t.symbol === 'AVGO')!
    expect(intent.side).toBe(OrderSide.Sell)
    expect(BigInt(intent.quantityAtoms) / quantityScale).toBeGreaterThan(0n)
    const entryMicros = BigInt('minimumEntryPriceMicros' in plan.levels ? plan.levels.minimumEntryPriceMicros : plan.levels.maximumEntryPriceMicros)
    expect(targetDollars(intent, entryMicros)).toBeGreaterThan(0n)
  })

  test('unfundable independent alternatives do not evict fundable core LONG, core SHORT (rank-3 fallback), or ETF orders', async () => {
    // 1. Core LONG: MSFT (held/pinned) crowds NVDA (fundable); AVGO (independent) is $120k/share (unfundable).
    // AVGO must be excluded and must NOT evict fundable NVDA.
    const longFixture = makeFundedPeersFixture({
      minute: 61,
      shortAllowed: false,
      buyingPowerMicros: '4000000000',
      held: [heldSpec('MSFT', 10n, { marketPriceMicros: '100000000', averageEntryPriceMicros: '100000000' })],
      xenonFilledSymbols: ['MSFT'],
      priceFor: (s) => (s === 'AVGO' ? 120_000 : 100),
      specs: {
        MSFT: { retBps: 140, signs: '++++++++' },
        NVDA: { retBps: 130, signs: '+++++++-' },
        AVGO: { retBps: 110, signs: '+-+-+-+-' },
        QQQ: { retBps: 45, signs: '++--++--' },
      },
    })
    const longBatch = prepareBatch(longFixture, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(requestedCandidateSymbols(longBatch.plan)).toEqual(['NVDA', 'QQQ'])
    const longFunded = await fundSingleWinner(longFixture, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(longFunded.calledSymbols).toEqual(['NVDA', 'QQQ'])
    expect(longFunded.target.selectedSymbols).toHaveLength(1)
    const longWinner = longFunded.target.selectedSymbols[0]!
    expect(BigInt(longFunded.target.exitPolicy.plans[longWinner]!.maximumQuantityAtoms)).toBeGreaterThan(0n)

    // 2. Core SHORT with rank-3 fallback:
    // Held MSFT crowds NVDA (rank 1, fundable SHORT). AVGO (rank 2, independent) has zero-share bid depth (unfundable).
    // AMD (rank 3, independent) is fundable SHORT. Planner must skip AVGO and pick AMD over crowded NVDA.
    const shortFixture = makeFundedPeersFixture({
      minute: 61,
      shortAllowed: true,
      held: [heldSpec('MSFT', 10n, { short: true, marketPriceMicros: '100000000', averageEntryPriceMicros: '100000000' })],
      xenonFilledSymbols: ['MSFT'],
      defaultRetBps: -5,
      spreadHalfFor: (s) => (s === 'IWM' ? 0.02 : 0.01),
      bidSizeFor: (s) => (s === 'AVGO' ? 0.5 : 5_000),
      volumeFor: (s) => (s === 'AVGO' ? 1 : 50_000),
      specs: {
        MSFT: { retBps: -140, signs: '++++++++' },
        NVDA: { retBps: -130, signs: '+++++++-' },
        AVGO: { retBps: -110, signs: '+-+-+-+-' },
        AMD: { retBps: -95, signs: '++--++--' },
        QQQ: { retBps: -45, signs: '++++----' },
      },
    })
    const shortBatch = prepareBatch(shortFixture, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(requestedCandidateSymbols(shortBatch.plan)).toEqual(['AMD', 'QQQ'])
    const shortFunded = await fundSingleWinner(shortFixture, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(shortFunded.target.selectedSymbols).toEqual(['AMD'])
    const amdPlan = shortFunded.target.exitPolicy.plans['AMD']!
    expect(BigInt(amdPlan.maximumQuantityAtoms) / quantityScale).toBeGreaterThan(0n)

    // 3. ETF: Held AMD crowds QQQ (fundable ETF); IWM (independent ETF) is $120k/share (unfundable).
    // Unfundable IWM must NOT evict QQQ from planner emission.
    const etfFixture = makeFundedPeersFixture({
      minute: 61,
      shortAllowed: false,
      buyingPowerMicros: '4000000000',
      held: [heldSpec('AMD', 10n, { marketPriceMicros: '100000000', averageEntryPriceMicros: '100000000' })],
      xenonFilledSymbols: ['AMD'],
      priceFor: (s) => (s === 'IWM' ? 120_000 : 100),
      specs: {
        AMD: { retBps: 140, signs: '++++++++' },
        MSFT: { retBps: 120, signs: '++--++--' },
        QQQ: { retBps: 50, signs: '+++++++-' },
        IWM: { retBps: 40, signs: '+-+-+-+-' },
      },
    })
    const etfBatch = prepareBatch(etfFixture, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(requestedCandidateSymbols(etfBatch.plan)).toEqual(['MSFT', 'QQQ'])
    const etfFunded = await fundSingleWinner(etfFixture, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(BigInt(etfFunded.target.exitPolicy.plans[etfFunded.target.selectedSymbols[0]!]!.maximumQuantityAtoms)).toBeGreaterThan(0n)
  })

  test('incomplete peer evidence preserves deterministic ranking and funds the ranked leader', async () => {
    const fixture = makeFundedPeersFixture({
      minute: 61,
      shortAllowed: false,
      held: [heldSpec('MSFT', 10n, { marketPriceMicros: '100000000', averageEntryPriceMicros: '100000000' })],
      xenonFilledSymbols: ['MSFT'],
      // Dropping odd minutes breaks adjacent matched returns so correlation is null.
      skipBar: (symbol, barMinute) => symbol === 'MSFT' && barMinute > 30 && barMinute < 60 && barMinute % 2 === 1,
      specs: {
        MSFT: { retBps: 140, signs: '++++++++' },
        NVDA: { retBps: 130, signs: '+++++++-' },
        AVGO: { retBps: 100, signs: '+-+-+-+-' },
        QQQ: { retBps: 45, signs: '++--++--' },
      },
    })

    const batch = prepareBatch(fixture, OBSERVED_TRIPLE_RISK_FLAGS)
    // Evidence incomplete -> keep deterministic rank leader NVDA, do not swap to AVGO.
    expect(requestedCandidateSymbols(batch.plan)).toEqual(['NVDA', 'QQQ'])

    const { target, doc } = await fundSingleWinner(fixture, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(target.selectedSymbols).toEqual(['NVDA'])
    const intent = doc.targetPlan.intentTargets.find((t) => t.symbol === 'NVDA')!
    expect(BigInt(intent.quantityAtoms) / quantityScale).toBeGreaterThan(0n)
    expect(BigInt(intent.quantityAtoms) / quantityScale).toBeLessThanOrEqual(10n)
  })

  test('pinned underfilled ETF reconciles heldCapPpb with peer independence without evicting fundable orders', async () => {
    // Pinned underfilled QQQ (-10 shares @ $99.65).
    // When independent AVGO ($100) is fundable under heldCapPpb, AVGO beats QQQ-crowded NVDA.
    const fundable = makeFundedPeersFixture({
      minute: 61,
      shortAllowed: true,
      held: [
        heldSpec('QQQ', 10n, {
          short: true,
          marketPriceMicros: '99650000',
          averageEntryPriceMicros: '99650000',
        }),
      ],
      xenonFilledSymbols: ['QQQ'],
      defaultRetBps: -5,
      spreadHalfFor: (s) => (s === 'IWM' ? 0.02 : 0.01),
      priceFor: () => 100,
      specs: {
        QQQ: { retBps: -50, signs: '++++++++' },
        NVDA: { retBps: -130, signs: '+++++++-' },
        AVGO: { retBps: -100, signs: '+-+-+-+-' },
        MSFT: { retBps: -90, signs: '++--++--' },
      },
    })
    const fundableBatch = prepareBatch(fundable, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(requestedCandidateSymbols(fundableBatch.plan)).toEqual(['AVGO', 'MSFT'])
    const fundableRes = await fundSingleWinner(fundable, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(fundableRes.target.selectedSymbols).toEqual(['AVGO'])
    const avgoShares = BigInt(fundableRes.target.exitPolicy.plans['AVGO']!.maximumQuantityAtoms) / quantityScale
    expect(avgoShares).toBeGreaterThan(0n)
    // QQQ (-10 shares @ $99.65 = $996.50) vs ~$51.8k planned ETF cap yields heldCapPpb ≈ 1.9%,
    // scaling the ~$108k core AVGO target down to ~$2,075 (~20 shares @ $99.00).
    expect(avgoShares).toBeLessThanOrEqual(21n)

    // When AVGO ($2,500) exceeds the reconciled heldCapPpb cap (~$2,075) with QQQ (-10 shares),
    // AVGO must be excluded without evicting fundable MSFT (or other legs).
    const unfundable = makeFundedPeersFixture({
      minute: 61,
      shortAllowed: true,
      held: [
        heldSpec('QQQ', 10n, {
          short: true,
          marketPriceMicros: '99650000',
          averageEntryPriceMicros: '99650000',
        }),
      ],
      xenonFilledSymbols: ['QQQ'],
      defaultRetBps: -5,
      spreadHalfFor: (s) => (s === 'IWM' ? 0.02 : 0.01),
      priceFor: (s) => (s === 'AVGO' ? 2_500 : 100),
      volumeFor: (s) => (s === 'AVGO' || s === 'QQQ' || s === 'MSFT' ? 50_000 : 3),
      bidSizeFor: (s) => (s === 'AVGO' || s === 'QQQ' || s === 'MSFT' ? 5_000 : 0.5),
      specs: {
        QQQ: { retBps: -50, signs: '++++++++' },
        AVGO: { retBps: -120, signs: '+-+-+-+-' },
        MSFT: { retBps: -90, signs: '++--++--' },
      },
    })
    const unfundableBatch = prepareBatch(unfundable, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(requestedCandidateSymbols(unfundableBatch.plan)).toEqual(['MSFT'])
    const unfundableRes = await fundSingleWinner(unfundable, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(unfundableRes.target.selectedSymbols).toEqual(['MSFT'])
    const msftShares = BigInt(unfundableRes.target.exitPolicy.plans['MSFT']!.maximumQuantityAtoms) / quantityScale
    expect(msftShares).toBeGreaterThan(0n)
    expect(msftShares).toBeLessThanOrEqual(21n)
  })

  test('pre-Jev P2 reentry loss blocks rank-2 independent peer and falls back to rank-3 respecting cluster cap', async () => {
    const fixture = makeFundedPeersFixture({
      minute: 61,
      shortAllowed: false,
      held: [heldSpec('MSFT', 10n, { marketPriceMicros: '100000000', averageEntryPriceMicros: '100000000' })],
      xenonFilledSymbols: ['MSFT'],
      specs: {
        MSFT: { retBps: 140, signs: '++++++++' },
        NVDA: { retBps: 130, signs: '+++++++-' },
        AVGO: { retBps: 110, signs: '+-+-+-+-' },
        AMD: { retBps: 95, signs: '++--++--' },
        QQQ: { retBps: 45, signs: '++++----' },
      },
    })
    const closedRoundTrips: readonly SessionClosedRoundTrip[] = [
      { symbol: 'AVGO', side: 'LONG', netPnlMicros: '-25000000', closedAt: xenonTestSession.at(40) },
    ]
    const extra = { sessionClosedRoundTrips: closedRoundTrips }

    const batch = prepareBatch(fixture, OBSERVED_TRIPLE_RISK_FLAGS, extra)
    // AVGO blocked by P2 reentry loss -> AMD (rank 3, independent SEMI) wins over crowded NVDA; max 1 SEMI.
    expect(requestedCandidateSymbols(batch.plan)).toEqual(['AMD', 'QQQ'])

    const { calledSymbols, target, doc } = await fundSingleWinner(fixture, OBSERVED_TRIPLE_RISK_FLAGS, extra)
    expect(calledSymbols).toEqual(['AMD', 'QQQ'])
    expect(target.selectedSymbols).toEqual(['AMD'])
    const intent = doc.targetPlan.intentTargets.find((t) => t.symbol === 'AMD')!
    expect(BigInt(intent.quantityAtoms) / quantityScale).toBeGreaterThan(0n)
    expect(BigInt(intent.quantityAtoms) / quantityScale).toBeLessThanOrEqual(10n)
  })

  test('does not invoke peerIndexFor when disabled, on V59, or at F1 minute 1, and invokes once when enabled at P2', () => {
    const v60P2 = makeFundedPeersFixture({
      minute: 60,
      shortAllowed: false,
      specs: {
        NVDA: { retBps: 140, signs: '++++++++' },
        AVGO: { retBps: 110, signs: '+-+-+-+-' },
        MSFT: { retBps: 130, signs: '+++++++-' },
        QQQ: { retBps: 45, signs: '++--++--' },
      },
    })

    // 1. V60 with observedRanking OFF: resolveXenonV59LiveSignalOptions omits peerIndexFor & eligibleObservedP2Order
    const offOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(v60P2.owned.verified, undefined, { featureFlags: OBSERVED_OFF_FLAGS }),
    )
    expect(offOpts.peerIndexFor).toBeUndefined()
    expect(offOpts.eligibleObservedP2Order).toBeUndefined()
    let offCalls = 0
    const offPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(v60P2.owned.verified, {
        ...offOpts,
        featureFlags: OBSERVED_OFF_FLAGS,
        peerIndexFor: () => {
          offCalls += 1
          return null
        },
      }),
    )
    expect(offCalls).toBe(0)
    expect(offPlan.orders.filter((o) => o.action === 'ENTER').length).toBeGreaterThan(0)

    // 2. V59 with observedRanking ON: no peerIndexFor call
    const v59 = makeFundedPeersFixture({
      minute: 60,
      protocolDocument: candidateJevProtocolV59Document,
      shortAllowed: false,
      specs: {
        NVDA: { retBps: 140, signs: '++++++++' },
        MSFT: { retBps: 130, signs: '+++++++-' },
        QQQ: { retBps: 45, signs: '+++++++-' },
      },
    })
    const v59Opts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(v59.owned.verified, undefined, { featureFlags: OBSERVED_ON_FLAGS }),
    )
    expect(v59Opts.peerIndexFor).toBeUndefined()
    let v59Calls = 0
    const v59Plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(v59.owned.verified, {
        ...v59Opts,
        featureFlags: OBSERVED_ON_FLAGS,
        peerIndexFor: () => {
          v59Calls += 1
          return null
        },
      }),
    )
    expect(v59Calls).toBe(0)
    expect(v59Plan.orders.filter((o) => o.action === 'ENTER').length).toBeGreaterThan(0)

    // 3. V60 with observedRanking ON at F1 minute 1: no peerIndexFor call
    const f1 = makeFundedPeersFixture({ minute: 1, shortAllowed: true })
    let f1Calls = 0
    Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(f1.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
        peerIndexFor: () => {
          f1Calls += 1
          return null
        },
      }),
    )
    expect(f1Calls).toBe(0)

    // 4. V60 with observedRanking ON at P2 minute 60 (even with multiple re-selection passes): exactly 1 lookup
    const onOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(v60P2.owned.verified, undefined, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS }),
    )
    expect(onOpts.peerIndexFor).toBeDefined()
    let onCalls = 0
    const onPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(v60P2.owned.verified, {
        ...onOpts,
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
        peerIndexFor: (startMin) => {
          onCalls += 1
          return onOpts.peerIndexFor!(startMin)
        },
      }),
    )
    expect(onCalls).toBe(1)
    expect(onPlan.orders.filter((o) => o.action === 'ENTER').map((o) => o.symbol)).toEqual(['MSFT', 'AVGO', 'QQQ'])
  })
})
