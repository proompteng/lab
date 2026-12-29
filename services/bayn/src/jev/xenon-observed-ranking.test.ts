import { describe, expect, test } from 'bun:test'
import { Effect, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { resolveBaynFeatureFlagsOverride } from '../feature-flags/catalog'
import { canonicalHashV1Result } from '../hash'
import { regularEquitySessions } from '../market-hours'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { JevBatchPlanVersion, JevCandidatePlanStatus, JevCandidateResultStatus, makeJevBatchResult } from './batch'
import { decideJevEntry } from './decision'
import { makeJevEvaluationReceipt, JevOutcome } from './evidence'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { JevPurpose } from './portfolio'
import {
  candidateJevProtocolV58Document,
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
} from './protocol'
import { JevResolutionStatus, makeJevResolution } from './resolution'
import { prepareJevTradingSignalBatch, xenonV59RequestFromObservation } from './trading-signals'
import { v52CandidateSymbols } from './v47-equity-policy'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import { type V59XenonJevRequest } from './v59-xenon-jev-questions'
import {
  isV60PaperObservedRankingProtocol,
  xenonEntryOrdersWithFeatures,
  xenonOrders,
  type XenonSignalFeatureFlags,
} from './xenon-signals'

const { calendar, sessionDate } = streamingFixtureRequest()
const session = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!
const open = session.openAt
const openMs = Date.parse(open)
const at = (minute: number, extraMs = 0) => new Date(openMs + minute * 60_000 + extraMs).toISOString()

const priorDates = [
  '2026-08-21',
  '2026-08-24',
  '2026-08-25',
  '2026-08-26',
  '2026-08-27',
  '2026-08-28',
  '2026-08-31',
  '2026-09-01',
  '2026-09-02',
  '2026-09-03',
] as const

const makeFlags = (overrides?: Partial<XenonSignalFeatureFlags>): XenonSignalFeatureFlags => ({
  ...resolveBaynFeatureFlagsOverride(),
  ...overrides,
})

const makeQuote = (
  symbol: string,
  midPrice: number,
  spreadBps: number,
  bidSize: number,
  askSize: number,
  eventAt: string,
  ingestedAt = eventAt,
) => {
  const half = (midPrice * spreadBps) / 20_000
  return {
    symbol,
    bidPrice: midPrice - half,
    askPrice: midPrice + half,
    bidSize,
    askSize,
    eventAt,
    ingestedAt,
  }
}

const makeObservation = (options: {
  readonly minute: number
  readonly protocol?:
    | typeof candidateJevProtocolV60Document
    | typeof candidateJevProtocolV59Document
    | typeof candidateJevProtocolV58Document
  readonly ret30Bps?: Readonly<Record<string, number>>
  readonly defaultRet30Bps?: number
  readonly spreadBps?: Readonly<Record<string, number>>
  readonly defaultSpreadBps?: number
  readonly bidSize?: Readonly<Record<string, number>>
  readonly askSize?: Readonly<Record<string, number>>
  readonly quoteEventAt?: Readonly<Record<string, string>>
  readonly quoteIngestedAt?: Readonly<Record<string, string>>
  readonly crossedQuotes?: readonly string[]
  readonly omitQuotes?: readonly string[]
  readonly candidateExclusions?: readonly {
    readonly symbol: string
    readonly reason: 'not-ready' | 'freshness'
    readonly message: string
  }[]
  readonly maximumQuoteAgeMs?: number
  readonly barOverrides?: readonly {
    readonly symbol: string
    readonly minute: number
    readonly close: number
    readonly volume?: number
  }[]
  readonly positions?: readonly {
    readonly symbol: string
    readonly quantityAtoms: string
    readonly marketPriceMicros: string
  }[]
  readonly xenonFilledSymbols?: readonly string[]
  readonly trending?: boolean
}) => {
  const m = options.minute
  const observedAt = at(m + 1, 1_000)
  const defaultRet = options.defaultRet30Bps ?? 15
  const trending = options.trending ?? true
  const omit = new Set(options.omitQuotes ?? [])
  const crossed = new Set(options.crossedQuotes ?? [])

  const barMinutes = new Set<number>([0, 1, 29])
  for (let t = Math.max(0, m - 35); t <= m; t++) barMinutes.add(t)

  const originEnd = m - (m % 15) >= 45 && m % 15 <= 2 ? m - (m % 15) : m
  const startMin = Math.max(0, originEnd - 30)

  const closeFor = (symbol: string, t: number): number => {
    const ov = options.barOverrides?.find((b) => b.symbol === symbol && b.minute === t)
    if (ov !== undefined) return ov.close
    const targetRet = options.ret30Bps?.[symbol] ?? defaultRet
    if (t <= startMin) return 100
    const span = Math.max(1, originEnd - startMin)
    const frac = Math.min(1, Math.max(0, (t - startMin) / span))
    return 100 * (1 + (targetRet * frac) / 10_000)
  }

  const bars = v52CandidateSymbols.flatMap((symbol) =>
    [...barMinutes]
      .sort((a, b) => a - b)
      .map((t) => {
        const ov = options.barOverrides?.find((b) => b.symbol === symbol && b.minute === t)
        const close = closeFor(symbol, t)
        return {
          symbol,
          final: true,
          eventAt: at(t),
          open: t === 0 ? 100 : close * 0.9999,
          close,
          volume: ov?.volume ?? 1_000,
        }
      }),
  )

  const latestQuotes = Object.fromEntries(
    v52CandidateSymbols
      .filter((s) => !omit.has(s))
      .map((symbol) => {
        const px = closeFor(symbol, originEnd)
        if (crossed.has(symbol)) {
          return [
            symbol,
            {
              symbol,
              bidPrice: px + 0.05,
              askPrice: px - 0.05,
              bidSize: 600,
              askSize: 600,
              eventAt: options.quoteEventAt?.[symbol] ?? at(m + 1, 500),
              ingestedAt: options.quoteIngestedAt?.[symbol] ?? options.quoteEventAt?.[symbol] ?? at(m + 1, 500),
            },
          ]
        }
        return [
          symbol,
          makeQuote(
            symbol,
            px,
            options.spreadBps?.[symbol] ?? options.defaultSpreadBps ?? 2,
            options.bidSize?.[symbol] ?? 600,
            options.askSize?.[symbol] ?? 600,
            options.quoteEventAt?.[symbol] ?? at(m + 1, 500),
            options.quoteIngestedAt?.[symbol] ?? options.quoteEventAt?.[symbol] ?? at(m + 1, 500),
          ),
        ]
      }),
  )

  return {
    ...(options.protocol === undefined ? {} : { protocol: options.protocol }),
    ...(options.xenonFilledSymbols === undefined ? {} : { xenonFilledSymbols: options.xenonFilledSymbols }),
    xenonHistory: priorDates.map((date, index) => ({
      sessionDate: date,
      symbols: Object.fromEntries(
        v52CandidateSymbols.map((symbol) => [
          symbol,
          { close: trending ? 91 + index : 100, rangeBps: 200, volume: symbol === 'QQQ' ? 20_000 : 10_000 },
        ]),
      ),
    })),
    portfolio: {
      brokerState: {
        account: { equityMicros: '93005280000' },
        positions: options.positions ?? [],
      },
    },
    snapshot: {
      manifest: {
        calendar,
        sessionDate,
        rangeStartAt: open,
        rangeEndAt: at(m + 1),
        observedAt,
        ...(options.maximumQuoteAgeMs === undefined ? {} : { maximumQuoteAgeMs: options.maximumQuoteAgeMs }),
        ...(options.candidateExclusions === undefined ? {} : { candidateExclusions: options.candidateExclusions }),
      },
      bars,
      latestQuotes,
    },
  }
}

describe('xenon-signals V60 PAPER observed adaptive ranking', () => {
  test('activates strictly on V60 PAPER protocol with xenonObservedRanking === true and sets real observed tobUsd', () => {
    const obs = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      ret30Bps: { QQQ: 30, IWM: 45, AMD: 100, MSFT: 90, NVDA: 2 },
      askSize: { AMD: 400, MSFT: 500, IWM: 1200 },
    })
    const onFlags = makeFlags({ xenonObservedRanking: true })
    const offFlags = makeFlags({ xenonObservedRanking: false })

    expect(isV60PaperObservedRankingProtocol(candidateJevProtocolV60Document)).toBe(true)
    expect(isV60PaperObservedRankingProtocol(candidateJevProtocolV59Document)).toBe(false)
    expect(isV60PaperObservedRankingProtocol(candidateJevProtocolV58Document)).toBe(false)
    expect(
      isV60PaperObservedRankingProtocol({
        ...candidateJevProtocolV60Document,
        schemaVersion: 'bayn.jev.protocol.v99' as const,
      }),
    ).toBe(false)

    // Flag ON on V60 PAPER -> observed leaders + observedRanking marker + real execution-side tobUsd
    const active = Result.getOrThrow(xenonEntryOrdersWithFeatures(obs, { featureFlags: onFlags }))
    expect(active.map((c) => c.order.symbol)).toEqual(['AMD', 'MSFT', 'IWM'])
    for (const ctx of active) {
      expect(ctx.observedRanking).toBe(true)
      const q = obs.snapshot.latestQuotes[ctx.order.symbol]!
      expect(ctx.tobUsd).toBeCloseTo(q.askPrice * q.askSize, 6)
    }

    // SHORT direction sets ctx.tobUsd to bidPrice * bidSize
    const shortObs = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      defaultRet30Bps: -20,
      ret30Bps: { QQQ: -35, AMD: -95, MSFT: -85 },
      bidSize: { AMD: 450, MSFT: 550, QQQ: 1100 },
      askSize: { AMD: 10, MSFT: 10, QQQ: 10 },
    })
    const shortActive = Result.getOrThrow(xenonEntryOrdersWithFeatures(shortObs, { featureFlags: onFlags }))
    expect(shortActive.map((c) => [c.order.symbol, c.order.side])).toEqual([
      ['AMD', 'SHORT'],
      ['MSFT', 'SHORT'],
      ['QQQ', 'SHORT'],
    ])
    for (const ctx of shortActive) {
      expect(ctx.observedRanking).toBe(true)
      const q = shortObs.snapshot.latestQuotes[ctx.order.symbol]!
      expect(ctx.tobUsd).toBeCloseTo(q.bidPrice * q.bidSize, 6)
    }

    // Flag OFF -> byte-identical legacy behavior, no observedRanking marker
    const off = Result.getOrThrow(xenonEntryOrdersWithFeatures(obs, { featureFlags: offFlags }))
    const omitted = Result.getOrThrow(xenonEntryOrdersWithFeatures(obs))
    expect(off).toEqual(omitted)
    expect(off.map((c) => c.order.symbol)).toEqual(['NVDA', 'INTC', 'QQQ'])
    for (const ctx of off) {
      expect(ctx.observedRanking).toBeUndefined()
    }

    // V59 PAPER & V58 with flag ON -> strictly ignored, legacy output
    for (const olderProtocol of [candidateJevProtocolV59Document, candidateJevProtocolV58Document]) {
      const legacy = Result.getOrThrow(xenonEntryOrdersWithFeatures({ ...obs, protocol: olderProtocol }))
      const withFlag = Result.getOrThrow(
        xenonEntryOrdersWithFeatures({ ...obs, protocol: olderProtocol }, { featureFlags: onFlags }),
      )
      expect(withFlag).toEqual(legacy)
      for (const ctx of withFlag) {
        expect(ctx.observedRanking).toBeUndefined()
      }
    }

    // Opening sleeves (m=1, m=29) on V60 PAPER with flag ON -> untouched, no observedRanking marker
    for (const openMin of [1, 29]) {
      const openObs = makeObservation({ minute: openMin, protocol: candidateJevProtocolV60Document })
      const baseOpen = Result.getOrThrow(xenonEntryOrdersWithFeatures(openObs))
      const flagOpen = Result.getOrThrow(xenonEntryOrdersWithFeatures(openObs, { featureFlags: onFlags }))
      expect(flagOpen).toEqual(baseOpen)
      for (const ctx of flagOpen) {
        expect(ctx.observedRanking).toBeUndefined()
      }
    }
  })

  test('rejects future, stale, missing, crossed, zero-size quotes and respects candidateExclusions', () => {
    const obs = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      maximumQuoteAgeMs: 10_000,
      ret30Bps: { QQQ: 30, AMD: 100, NVDA: 85, AVGO: 70, MSFT: 90, AAPL: 65, AMZN: 60, GOOGL: 55, INTC: 40 },
      quoteEventAt: {
        AMD: at(181, 2_000), // future eventAt > observedAt (at(181, 1_000))
        NVDA: at(180, 0), // stale (> 10_000ms)
      },
      quoteIngestedAt: {
        AVGO: at(181, 2_000), // future ingestedAt
      },
      crossedQuotes: ['AMZN'], // crossed quote (bid > ask)
      askSize: {
        MSFT: 0, // zero ask size
      },
      candidateExclusions: [{ symbol: 'AAPL', reason: 'freshness', message: 'stale quote' }],
    })

    const active = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(obs, { featureFlags: makeFlags({ xenonObservedRanking: true }) }),
    )
    expect(active.map((c) => c.order.symbol)).toEqual(['GOOGL', 'INTC', 'QQQ'])
  })

  test('does not leak grace-tick bar 181 into originating minute 180 ranking', () => {
    const base = makeObservation({
      minute: 181,
      protocol: candidateJevProtocolV60Document,
      ret30Bps: { QQQ: 30, AMD: 100, MSFT: 90 },
    })
    const mutated = makeObservation({
      minute: 181,
      protocol: candidateJevProtocolV60Document,
      ret30Bps: { QQQ: 30, AMD: 100, MSFT: 90 },
      barOverrides: [
        // Huge fake spike on bar 181 (after originatingMinute 180)
        { symbol: 'TSLA', minute: 181, close: 150, volume: 999_999 },
        { symbol: 'NVDA', minute: 181, close: 150, volume: 999_999 },
      ],
    })
    const flags = makeFlags({ xenonObservedRanking: true })
    const r1 = Result.getOrThrow(xenonEntryOrdersWithFeatures(base, { graceMinutes: 2, featureFlags: flags }))
    const r2 = Result.getOrThrow(xenonEntryOrdersWithFeatures(mutated, { graceMinutes: 2, featureFlags: flags }))
    expect(r2).toEqual(r1)
  })

  test('wires observedRanking: true and real tobUsd end-to-end into Jev request with observedMarket', () => {
    const minute = 180
    const observedAt = at(minute + 1, 1_000)
    const portfolio = xenonOpeningPortfolioAt(observedAt)
    const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, candidateJevProtocolV60Document)
    const draft = nativeJevCycleDraft(protocol, calendar, portfolio.brokerState.account.accountId, 'a'.repeat(64))
    const perSymbol = <T>(get: (symbol: string) => T) =>
      Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
    const raw = makeIntradayMomentumTestSnapshot(
      protocol,
      query,
      perSymbol(() => 0.002),
      100,
      perSymbol(() => 10_000),
    )
    const startMs = Date.parse(query.rangeStartAt)
    const retFor = (symbol: string) =>
      symbol === 'AMD' ? 95 : symbol === 'MSFT' ? 85 : symbol === 'QQQ' ? 35 : symbol === 'NVDA' ? 2 : 15
    const closeAtMinute = (symbol: string, t: number) => {
      const frac = t <= 150 ? 0 : Math.min(1, (t - 150) / 30)
      return 100 * (1 + (retFor(symbol) * frac) / 10_000)
    }
    const bars = raw.bars.map((bar) => {
      const t = Math.round((Date.parse(bar.eventAt) - startMs) / 60_000)
      const close = closeAtMinute(bar.symbol, t)
      return {
        ...bar,
        open: close * 0.9999,
        high: close * 1.0005,
        low: close * 0.9995,
        close,
        volume: 2_000,
        vwap: close,
      }
    })
    const quotes = raw.quotes.map((quote) => {
      const close = closeAtMinute(quote.symbol, minute)
      return {
        ...quote,
        bidPrice: close - 0.01,
        askPrice: close + 0.01,
        bidSize: 500,
        askSize: 700,
      }
    })
    const trades = raw.trades.map((trade) => ({
      ...trade,
      price: closeAtMinute(trade.symbol, minute),
    }))
    const { snapshot } = streamingFixtureFromRaw({ ...raw, bars, quotes, trades }, query)
    const { xenonHistory, equityShortEligibility } = v59SessionFixture(
      query.candidateSymbols,
      portfolio.brokerState.account.accountId,
      observedAt,
      openMs,
      true,
      true,
    )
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

    const onContexts = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(owned.verified, {
        graceMinutes: 2,
        featureFlags: makeFlags({ xenonObservedRanking: true }),
      }),
    )
    expect(onContexts.map((c) => c.order.symbol)).toEqual(['AMD', 'MSFT', 'QQQ'])
    const amdCtx = onContexts[0]!
    expect(amdCtx.observedRanking).toBe(true)
    const amdQuote = snapshot.latestQuotes['AMD']!
    expect(amdCtx.tobUsd).toBeCloseTo(amdQuote.askPrice * amdQuote.askSize, 6)

    const entryInput = Result.getOrThrow(xenonV59RequestFromObservation(owned.verified, amdCtx))
    const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(entryInput.input))
    const builtState = built.jevRequest.state as { readonly candidate?: { readonly observedMarket?: unknown } }
    expect(builtState.candidate?.observedMarket).toBeDefined()

    const offContexts = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(owned.verified, {
        graceMinutes: 2,
        featureFlags: makeFlags({ xenonObservedRanking: false }),
      }),
    )
    expect(offContexts[0]!.observedRanking).toBeUndefined()
    const offInput = Result.getOrThrow(xenonV59RequestFromObservation(owned.verified, offContexts[0]!))
    const offBuilt = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(offInput.input))
    const offState = offBuilt.jevRequest.state as { readonly candidate?: { readonly observedMarket?: unknown } }
    expect(offState.candidate?.observedMarket).toBeUndefined()
  })

  test('supports grace continuation with pinned symbols, direction reversal rejection, unrelated holds, and rolling flag composition', () => {
    const base = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      ret30Bps: { QQQ: 30, AMD: 100, MSFT: 90 },
    })
    const flags = makeFlags({ xenonObservedRanking: true })
    const initial = Result.getOrThrow(xenonEntryOrdersWithFeatures(base, { featureFlags: flags }))
    expect(initial.map((c) => c.order.symbol)).toEqual(['AMD', 'MSFT', 'QQQ'])

    // Grace continuation with AMD filled (LONG)
    const first = initial[0]!.order
    const continued = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(
        {
          ...base,
          xenonFilledSymbols: [first.symbol],
          portfolio: {
            brokerState: {
              ...base.portfolio.brokerState,
              positions: [{ symbol: first.symbol, quantityAtoms: '100000000000', marketPriceMicros: '101000000' }],
            },
          },
        },
        { graceMinutes: 2, featureFlags: flags },
      ),
    )
    expect(continued.map((c) => c.order.symbol)).toEqual(['MSFT', 'QQQ'])
    for (const ctx of continued) expect(ctx.observedRanking).toBe(true)

    // Direction mismatch (filled AMD LONG, planner now SHORT) rejects remaining legs
    const reversedObs = makeObservation({
      minute: 181,
      protocol: candidateJevProtocolV60Document,
      defaultRet30Bps: -20,
      ret30Bps: { QQQ: -35, AMD: -100, MSFT: -90 },
      xenonFilledSymbols: [first.symbol],
      positions: [{ symbol: first.symbol, quantityAtoms: '100000000000', marketPriceMicros: '101000000' }],
    })
    expect(
      Result.getOrThrow(xenonEntryOrdersWithFeatures(reversedObs, { graceMinutes: 2, featureFlags: flags })),
    ).toEqual([])

    // Unrelated held position blocks new P2 entries
    expect(
      Result.getOrThrow(
        xenonOrders(
          {
            ...base,
            portfolio: {
              brokerState: {
                ...base.portfolio.brokerState,
                positions: [{ symbol: 'AAPL', quantityAtoms: '100000000000', marketPriceMicros: '101000000' }],
              },
            },
          },
          { featureFlags: flags },
        ),
      ),
    ).toEqual([])

    // Composes with xenonRetireRollingEntries (blocks P2)
    expect(
      Result.getOrThrow(
        xenonEntryOrdersWithFeatures(base, {
          featureFlags: makeFlags({ xenonObservedRanking: true, xenonRetireRollingEntries: true }),
        }),
      ),
    ).toEqual([])

    // Composes with xenonStrongRollingGate (blocks weak rqBps even when >= 10bp observed threshold)
    expect(
      Result.getOrThrow(
        xenonEntryOrdersWithFeatures(base, {
          featureFlags: makeFlags({ xenonObservedRanking: true, xenonStrongRollingGate: true }),
        }),
      ),
    ).toEqual([])

    // Composes with xenonSessionReentryGate (blocks recently stopped-out symbol)
    const reentryFiltered = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(base, {
        featureFlags: makeFlags({ xenonObservedRanking: true, xenonSessionReentryGate: true }),
        sessionClosedRoundTrips: [
          {
            symbol: 'AMD',
            side: 'LONG',
            netPnlMicros: '-125000000',
            closedMinute: 90,
          },
        ],
      }),
    )
    expect(reentryFiltered.map((c) => c.order.symbol)).toEqual(['MSFT', 'QQQ'])

    // Composes with xenonTripleRisk (scales notional up cleanly)
    const tripleContexts = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(base, {
        featureFlags: makeFlags({ xenonObservedRanking: true, xenonTripleRisk: true }),
      }),
    )
    expect(tripleContexts.map((c) => c.order.symbol)).toEqual(['AMD', 'MSFT', 'QQQ'])
    expect(tripleContexts[0]!.order.notionalUsd).toBeGreaterThan(initial[0]!.order.notionalUsd * 2.5)

    // Multi-checkpoint rotation: AM semi leader -> midday megacap reversal -> late spread blowout -> flat
    const rot1 = makeObservation({
      minute: 60,
      protocol: candidateJevProtocolV60Document,
      ret30Bps: { QQQ: 30, AMD: 90, MSFT: 70 },
    })
    const rot2 = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      defaultRet30Bps: -20,
      ret30Bps: { QQQ: -35, NVDA: -95, META: -85 },
    })
    const rot3 = makeObservation({
      minute: 240,
      protocol: candidateJevProtocolV60Document,
      ret30Bps: { QQQ: 30, AMD: 90, MSFT: 70 },
      defaultSpreadBps: 40,
    })
    expect(
      Result.getOrThrow(xenonEntryOrdersWithFeatures(rot1, { featureFlags: flags })).map((c) => [
        c.order.symbol,
        c.order.side,
      ]),
    ).toEqual([
      ['AMD', 'LONG'],
      ['MSFT', 'LONG'],
      ['QQQ', 'LONG'],
    ])
    expect(
      Result.getOrThrow(xenonEntryOrdersWithFeatures(rot2, { featureFlags: flags })).map((c) => [
        c.order.symbol,
        c.order.side,
      ]),
    ).toEqual([
      ['NVDA', 'SHORT'],
      ['META', 'SHORT'],
      ['QQQ', 'SHORT'],
    ])
    expect(Result.getOrThrow(xenonEntryOrdersWithFeatures(rot3, { featureFlags: flags }))).toEqual([])
  })

  test('runs full V60 PAPER entry decision pipeline (prepareJevTradingSignalBatch -> decideJevEntry) with clean ON/OFF parity', async () => {
    const minute = 180
    const observedAt = at(minute + 1, 1_000)
    const portfolio = xenonOpeningPortfolioAt(observedAt)
    const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, candidateJevProtocolV60Document)
    const draft = nativeJevCycleDraft(protocol, calendar, portfolio.brokerState.account.accountId, 'a'.repeat(64))
    const perSymbol = <T>(get: (symbol: string) => T) =>
      Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
    const raw = makeIntradayMomentumTestSnapshot(
      protocol,
      query,
      perSymbol(() => 0.002),
      100,
      perSymbol(() => 10_000),
    )
    const startMs = Date.parse(query.rangeStartAt)
    const retFor = (symbol: string) =>
      symbol === 'AMD' ? 95 : symbol === 'MSFT' ? 85 : symbol === 'QQQ' ? 35 : symbol === 'NVDA' ? 2 : 15
    const closeAtMinute = (symbol: string, t: number) => {
      const frac = t <= 150 ? 0 : Math.min(1, (t - 150) / 30)
      return 100 * (1 + (retFor(symbol) * frac) / 10_000)
    }
    const bars = raw.bars.map((bar) => {
      const t = Math.round((Date.parse(bar.eventAt) - startMs) / 60_000)
      const close = closeAtMinute(bar.symbol, t)
      return {
        ...bar,
        open: close * 0.9999,
        high: close * 1.0005,
        low: close * 0.9995,
        close,
        volume: 2_000,
        vwap: close,
      }
    })
    const quotes = raw.quotes.map((quote) => {
      const close = closeAtMinute(quote.symbol, minute)
      return {
        ...quote,
        bidPrice: close - 0.01,
        askPrice: close + 0.01,
        bidSize: 500,
        askSize: 700,
      }
    })
    const trades = raw.trades.map((trade) => ({
      ...trade,
      price: closeAtMinute(trade.symbol, minute),
    }))
    const { snapshot } = streamingFixtureFromRaw({ ...raw, bars, quotes, trades }, query)
    const { xenonHistory, equityShortEligibility } = v59SessionFixture(
      query.candidateSymbols,
      portfolio.brokerState.account.accountId,
      observedAt,
      openMs,
      true,
      true,
    )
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
    const expiresAt = new Date(Date.parse(observedAt) + protocol.inferenceValidityMs).toISOString()
    const startedMs = Date.parse(observedAt)

    const runPipeline = async (featureFlags: XenonSignalFeatureFlags) => {
      const prepared = Result.getOrThrow(
        prepareJevTradingSignalBatch(owned, expiresAt, JevBatchPlanVersion.V8, { featureFlags }),
      )
      const { plan } = prepared
      const readySymbols: string[] = []
      const observedMarketBySymbol: Record<string, unknown> = {}
      const tobUsdBySymbol: Record<string, number> = {}
      const candidates = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(startedMs)
          const out = []
          for (const candidate of plan.candidates) {
            if (candidate.status === JevCandidatePlanStatus.Excluded) {
              out.push({ status: JevCandidateResultStatus.Excluded as const, symbol: candidate.symbol })
              continue
            }
            readySymbols.push(candidate.symbol)
            const req = candidate.request
            const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request))
            const v59Req = built.jevRequest as V59XenonJevRequest
            const state = v59Req.state as { readonly candidate?: { readonly observedMarket?: unknown } }
            observedMarketBySymbol[candidate.symbol] = state.candidate?.observedMarket
            tobUsdBySymbol[candidate.symbol] = built.context.featureInputs.tobUsd
            const response = makeV59Response(v59Req)
            const startedAt = new Date(startedMs + 10).toISOString()
            const completedAt = new Date(startedMs + 150).toISOString()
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
            const jev = {
              status: 'RECEIVED' as const,
              inference: {
                requestHash: built.jevRequestHash,
                responseHash: Result.getOrThrow(canonicalHashV1Result(response)),
                startedAt: new Date(startedMs + 30).toISOString(),
                completedAt: new Date(startedMs + 130).toISOString(),
                response,
              },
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
        }).pipe(Effect.provide(TestClock.layer())),
      )
      const batchResult = Result.getOrThrow(
        makeJevBatchResult(plan, {
          schemaVersion: 'bayn.jev-batch-result.v1',
          batchId: plan.batchId,
          completedAt: new Date(startedMs + 200).toISOString(),
          candidates,
        }),
      )
      const decidedAt = new Date(startedMs + 210).toISOString()
      const decision = Result.getOrThrow(
        decideJevEntry(
          {
            observation: observation.payload,
            batchPlan: plan,
            batchResult,
            decidedAt,
          },
          { featureFlags },
        ),
      )
      return { readySymbols, observedMarketBySymbol, tobUsdBySymbol, decision }
    }

    const onRun = await runPipeline(makeFlags({ xenonObservedRanking: true }))
    expect(onRun.readySymbols.sort()).toEqual(['AMD', 'MSFT', 'QQQ'])
    for (const sym of onRun.readySymbols) {
      expect(onRun.observedMarketBySymbol[sym]).toBeDefined()
      const q = snapshot.latestQuotes[sym]!
      expect(onRun.tobUsdBySymbol[sym]).toBeCloseTo(q.askPrice * q.askSize, 6)
    }
    expect(onRun.decision.selectedSymbols.length).toBeGreaterThan(0)
    for (const sym of onRun.decision.selectedSymbols) {
      expect(['AMD', 'MSFT', 'QQQ']).toContain(sym)
    }
    expect(onRun.decision.selectedSymbols).not.toContain('NVDA')
    expect(onRun.decision.selectedSymbols).not.toContain('INTC')

    const offRun = await runPipeline(makeFlags({ xenonObservedRanking: false }))
    expect(offRun.readySymbols.sort()).toEqual(['INTC', 'NVDA', 'QQQ'])
    for (const sym of offRun.readySymbols) {
      expect(offRun.observedMarketBySymbol[sym]).toBeUndefined()
    }
    expect(offRun.decision.selectedSymbols.length).toBeGreaterThan(0)
    for (const sym of offRun.decision.selectedSymbols) {
      expect(['NVDA', 'INTC', 'QQQ']).toContain(sym)
    }
  })
})
