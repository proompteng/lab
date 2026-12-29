import { describe, expect, test } from 'bun:test'
import { Clock, Effect, Layer, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { OrderSide, type Fill } from '../execution/contracts'
import { legacyFillSchemaVersion } from '../execution/legacy-wire'
import { isV60PaperXenonProtocol } from './xenon-rolling-flags'
import { resolveBaynFeatureFlagsOverride } from '../feature-flags/catalog'
import { canonicalHashV1Result } from '../hash'
import { featureBarContentHash } from '../market-data/features/contract'
import technicalFixture from '../market-data/features/fixtures/technical-indicators-v1.json'
import { decodeTechnicalMarketFeature, TechnicalReadiness } from '../market-data/features/technical-contract'
import { incorporateMarketRecord } from '../market-data/streaming/projection'
import { constructStreamingSnapshot } from '../market-data/streaming/snapshot'
import { regularEquitySessions } from '../market-hours'
import { quantityScale } from '../quantity'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import {
  JevBatchPlanVersion,
  JevCandidatePlanStatus,
  JevCandidateResultStatus,
  JevEntryExclusion,
  makeJevBatchResult,
} from './batch'
import { JevClient } from './client'
import { decideJevEntry } from './decision'
import { entryInferenceFixtureLayer } from './entry-inference.test-support'
import { JevOutcome, makeJevEvaluationReceipt } from './evidence'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { decodeJevPortfolio, JevPurpose } from './portfolio'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import {
  candidateJevProtocolV58Document,
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
} from './protocol'
import { JevResolutionStatus, makeJevResolution } from './resolution'
import type { SessionStoppedSide } from './session-stop-cooldown'
import {
  prepareJevTradingSignalBatch,
  reproduceJevRequestFromObservation,
  reproduceJevTradingSignalBatchEvidence,
  resolveXenonV59LiveSignalOptions,
  xenonV59RequestFromObservation,
  type JevTradingSignalOptions,
} from './trading-signals'
import { v52CandidateSymbols } from './v47-equity-policy'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import { lintV59XenonJevRequest, type V59XenonJevRequest } from './v59-xenon-jev-questions'
import { ObservedMarketSchema, type ObservedMarket } from './xenon-observed-market'
import { xenonEntryOrdersWithFeatures, xenonOrders } from './xenon-signals'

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
  readonly observedAt?: string
  readonly maximumQuoteAgeMs?: number
  readonly protocolMaxQuoteAgeMs?: number
  readonly omitBarMinutes?: Readonly<Record<string, readonly number[]>>
  readonly barEventAtOverrides?: Readonly<Record<string, Readonly<Record<number, string>>>>
  readonly barOpenOverrides?: readonly {
    readonly symbol: string
    readonly minute: number
    readonly open: number
  }[]
  readonly barVolumeOverrides?: readonly {
    readonly symbol: string
    readonly minute: number
    readonly volume: number
  }[]
  readonly quoteOverrides?: Readonly<
    Record<
      string,
      {
        readonly symbol?: string
        readonly bidPrice: number
        readonly askPrice: number
        readonly bidSize: number
        readonly askSize: number
        readonly eventAt: string
        readonly ingestedAt?: string
      }
    >
  >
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
  const observedAt = options.observedAt ?? at(m + 1, 1_000)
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

  const bars = v52CandidateSymbols.flatMap((symbol) => {
    const omittedForSym = new Set(options.omitBarMinutes?.[symbol] ?? [])
    return [...barMinutes]
      .sort((a, b) => a - b)
      .filter((t) => !omittedForSym.has(t))
      .map((t) => {
        const ov = options.barOverrides?.find((b) => b.symbol === symbol && b.minute === t)
        const openOv = options.barOpenOverrides?.find((b) => b.symbol === symbol && b.minute === t)
        const volOv = options.barVolumeOverrides?.find((b) => b.symbol === symbol && b.minute === t)
        const close = closeFor(symbol, t)
        return {
          symbol,
          final: true,
          eventAt: options.barEventAtOverrides?.[symbol]?.[t] ?? at(t),
          open: openOv?.open ?? (t === 0 ? 100 : close * 0.9999),
          close,
          volume: volOv?.volume ?? ov?.volume ?? 1_000,
        }
      })
  })

  const latestQuotes = Object.fromEntries(
    v52CandidateSymbols
      .filter((s) => !omit.has(s))
      .map((symbol) => {
        const qOverride = options.quoteOverrides?.[symbol]
        if (qOverride !== undefined) return [symbol, qOverride]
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

  const protocol =
    options.protocol === undefined
      ? undefined
      : options.protocolMaxQuoteAgeMs === undefined
        ? options.protocol
        : { ...options.protocol, maximumQuoteAgeMs: options.protocolMaxQuoteAgeMs }

  return {
    ...(protocol === undefined ? {} : { protocol }),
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
    const onFlags = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true })
    const offFlags = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: false })

    expect(isV60PaperXenonProtocol(candidateJevProtocolV60Document)).toBe(true)
    expect(isV60PaperXenonProtocol(candidateJevProtocolV59Document)).toBe(false)
    expect(isV60PaperXenonProtocol(candidateJevProtocolV58Document)).toBe(false)
    expect(
      isV60PaperXenonProtocol({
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
      xenonEntryOrdersWithFeatures(obs, {
        featureFlags: resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true }),
      }),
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
    const flags = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true })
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
        featureFlags: resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true }),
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
        featureFlags: resolveBaynFeatureFlagsOverride({ xenonObservedRanking: false }),
      }),
    )
    expect(offContexts[0]!.observedRanking).toBeUndefined()
    const offInput = Result.getOrThrow(xenonV59RequestFromObservation(owned.verified, offContexts[0]!))
    const offBuilt = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(offInput.input))
    const offState = offBuilt.jevRequest.state as { readonly candidate?: { readonly observedMarket?: unknown } }
    expect(offState.candidate?.observedMarket).toBeUndefined()
  })

  test('supports grace continuation with pinned symbols, direction reversal rejection, unrelated holds, and reentry after a loss', () => {
    const base = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      ret30Bps: { QQQ: 30, AMD: 100, MSFT: 90 },
    })
    const flags = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true })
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

    // The standard v60 reentry policy applies before observed ranking so the next qualifying cluster peer replaces AMD.
    const reentryFiltered = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(base, {
        featureFlags: resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true }),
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
    const reentrySymbols = reentryFiltered.map((c) => c.order.symbol)
    expect(reentrySymbols).toHaveLength(3)
    expect(reentrySymbols).not.toContain('AMD')
    expect(reentrySymbols[0]).toBe('MSFT')
    expect(portfolioRiskClusterForSymbol(reentrySymbols[1]!)).toBe('SEMICONDUCTORS')
    expect(reentrySymbols[2]).toBe('QQQ')

    // When every symbol in SEMICONDUCTORS is blocked by reentry losses, do not backfill from another cluster.
    const allSemisBlocked = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(base, {
        featureFlags: resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true }),
        sessionClosedRoundTrips: v52CandidateSymbols
          .filter((sym) => portfolioRiskClusterForSymbol(sym) === 'SEMICONDUCTORS')
          .map((sym) => ({
            symbol: sym,
            side: 'LONG' as const,
            netPnlMicros: '-125000000',
            closedMinute: 90,
          })),
      }),
    )
    expect(allSemisBlocked.map((c) => c.order.symbol)).toEqual(['MSFT', 'QQQ'])

    // Composes with xenonTripleRisk (scales notional up cleanly)
    const tripleContexts = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(base, {
        featureFlags: resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true, xenonTripleRisk: true }),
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

  test('never substitutes an older or newer bar when the exact 5m bar is missing', () => {
    const flags = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true })

    // 1. Missing bar 175 (endMinute - 5) with a sharp jump at bar 179 (-30bp from 179->180):
    // must NOT substitute 179; retRecentBps must stay null so AMD is preserved.
    const missingExactWithNewer = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      ret30Bps: { QQQ: 30, AMD: 100, MSFT: 80, NVDA: 50 },
      omitBarMinutes: { AMD: [175] },
      barOverrides: [{ symbol: 'AMD', minute: 179, close: 101.35 }],
    })
    const res1 = Result.getOrThrow(xenonEntryOrdersWithFeatures(missingExactWithNewer, { featureFlags: flags }))
    expect(res1.map((c) => c.order.symbol)).toEqual(['AMD', 'MSFT', 'QQQ'])

    // 2. Missing bars 175..179 with a spike at bar 170 (endMinute - 10):
    // must NOT substitute 170 for retRecentBps; AMD stays selected (path efficiency reflects the real bar-170 spike).
    const missingExactWithOlder = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      ret30Bps: { QQQ: 30, AMD: 100, MSFT: 80, NVDA: 50 },
      omitBarMinutes: { AMD: [175, 176, 177, 178, 179] },
      barOverrides: [{ symbol: 'AMD', minute: 170, close: 101.35 }],
    })
    const res2 = Result.getOrThrow(xenonEntryOrdersWithFeatures(missingExactWithOlder, { featureFlags: flags }))
    expect(res2.map((c) => c.order.symbol)).toEqual(['MSFT', 'AMD', 'QQQ'])
  })

  test('never fill-forwards missing 30m endpoint bars for SMH or QQQ and rotates honestly', () => {
    const flags = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true })

    // QQQ misses bar 180 (has 179), SMH misses bar 150 (has 149): neither may fill-forward.
    const gappedEndpoints = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      ret30Bps: { QQQ: 30, IWM: 45, SMH: 120, AMD: 95, MSFT: 80 },
      omitBarMinutes: {
        QQQ: [180],
        SMH: [150],
      },
    })
    const res = Result.getOrThrow(xenonEntryOrdersWithFeatures(gappedEndpoints, { featureFlags: flags }))
    expect(res.map((c) => [c.order.symbol, c.order.side])).toEqual([
      ['AMD', 'LONG'],
      ['MSFT', 'LONG'],
      ['IWM', 'LONG'],
    ])
  })

  test('does not let a severely gapped sparse window inflate pathEfficiency to 1.0', () => {
    const flags = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true })

    // AMD has only 3 bars (150, 165, 180) with same +80bp return as complete-bar NVDA.
    // Give NVDA a gentle zigzag so its true pathEfficiency is ~0.75 (effFactor = 0.875).
    // A 3-bar AMD would falsely get pathEfficiency = 1.0 (effFactor = 1.0) and beat NVDA!
    // With sparse gating, AMD gets pathEfficiency = null (neutral 0.5 -> effFactor = 0.75) and loses to NVDA.
    const zigzagOverrides: { symbol: string; minute: number; close: number }[] = []
    for (let t = 151; t < 180; t++) {
      const base = 100 * (1 + (80 * (t - 150)) / 30 / 10_000)
      const wobble = t % 2 === 0 ? 0.004 : -0.004
      zigzagOverrides.push({ symbol: 'NVDA', minute: t, close: base + wobble })
    }
    const omitAmdMiddle: number[] = []
    for (let t = 151; t < 180; t++) {
      if (t !== 165) omitAmdMiddle.push(t)
    }

    const obs = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      ret30Bps: { QQQ: 30, AMD: 80, NVDA: 80, MSFT: 70 },
      omitBarMinutes: { AMD: omitAmdMiddle },
      barOverrides: zigzagOverrides,
    })
    const res = Result.getOrThrow(xenonEntryOrdersWithFeatures(obs, { featureFlags: flags }))
    expect(res.map((c) => c.order.symbol)).toEqual(['NVDA', 'MSFT', 'QQQ'])
  })

  test('fails closed per symbol on malformed bar price/volume and ignores sub-millisecond non-boundary bars', () => {
    const flags = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true })

    const obs = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      ret30Bps: { QQQ: 30, AMD: 120, NVDA: 110, AVGO: 100, INTC: 90, MSFT: 80, AAPL: 70 },
      barVolumeOverrides: [
        { symbol: 'AMD', minute: 170, volume: -10 },
        { symbol: 'NVDA', minute: 170, volume: Number.NaN },
      ],
      barOpenOverrides: [{ symbol: 'AVGO', minute: 170, open: 0 }],
      // Sub-millisecond non-boundary timestamp for MSFT bar 180 -> must be ignored, not snapped to minute 180
      barEventAtOverrides: {
        MSFT: {
          180: new Date(openMs + 180 * 60_000)
            .toISOString()
            .replace('Z', '')
            .replace(/\.000$/, '.000500000Z'),
        },
      },
    })
    const res = Result.getOrThrow(xenonEntryOrdersWithFeatures(obs, { featureFlags: flags }))
    expect(res.map((c) => c.order.symbol)).toEqual(['INTC', 'AAPL', 'QQQ'])
  })

  test('enforces nanosecond causality, session-open lower bound, quote-age fallback, share units, and one-sided rejection in extractObservedQuote', () => {
    const flags = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true })
    const cutoffIso = at(181, 1_000)
    const futureNs = new Date(openMs + 181 * 60_000 + 1_000).toISOString().replace('Z', '500000Z')
    const oneNsOlder = new Date(openMs + 181 * 60_000 + 999).toISOString().replace('Z', '999999Z')

    // 1. Sub-ms future eventAt, sub-ms future ingestedAt, pre-session eventAt, one-sided quote, symbol mismatch,
    //    and share-unit depth (< $5,000 at 40 shares * $100.80 = $4,032; must NOT multiply by 100!)
    const obs = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      observedAt: cutoffIso,
      ret30Bps: {
        QQQ: 30,
        AMD: 120,
        NVDA: 115,
        AVGO: 110,
        INTC: 105,
        MU: 100,
        MRVL: 95,
        MSFT: 90,
      },
      quoteOverrides: {
        // Sub-ms future eventAt (> observedAt by 500us)
        AMD: {
          symbol: 'AMD',
          bidPrice: 101.19,
          askPrice: 101.21,
          bidSize: 600,
          askSize: 600,
          eventAt: futureNs,
          ingestedAt: cutoffIso,
        },
        // Sub-ms future ingestedAt (> observedAt by 500us)
        NVDA: {
          symbol: 'NVDA',
          bidPrice: 101.14,
          askPrice: 101.16,
          bidSize: 600,
          askSize: 600,
          eventAt: at(181, 500),
          ingestedAt: futureNs,
        },
        // Pre-session quote (before session open)
        AVGO: {
          symbol: 'AVGO',
          bidPrice: 101.09,
          askPrice: 101.11,
          bidSize: 600,
          askSize: 600,
          eventAt: new Date(openMs - 60_000).toISOString(),
          ingestedAt: cutoffIso,
        },
        // One-sided quote (bidPrice=0, bidSize=0)
        INTC: {
          symbol: 'INTC',
          bidPrice: 0,
          askPrice: 101.06,
          bidSize: 0,
          askSize: 600,
          eventAt: at(181, 500),
          ingestedAt: cutoffIso,
        },
        // Mismatched quote symbol
        MU: {
          symbol: 'WRONG',
          bidPrice: 100.99,
          askPrice: 101.01,
          bidSize: 600,
          askSize: 600,
          eventAt: at(181, 500),
          ingestedAt: cutoffIso,
        },
        // Share units: 40 shares * ~$100.95 = ~$4,038 < $5,000 -> rejected (never multiplied by 100!)
        MRVL: {
          symbol: 'MRVL',
          bidPrice: 100.94,
          askPrice: 100.96,
          bidSize: 600,
          askSize: 40,
          eventAt: at(181, 500),
          ingestedAt: cutoffIso,
        },
        // Share units: 60 shares * ~$100.91 = ~$6,054 >= $5,000 -> admitted
        MSFT: {
          symbol: 'MSFT',
          bidPrice: 100.89,
          askPrice: 100.91,
          bidSize: 600,
          askSize: 60,
          eventAt: at(181, 500),
          ingestedAt: cutoffIso,
        },
      },
    })
    const res = Result.getOrThrow(xenonEntryOrdersWithFeatures(obs, { featureFlags: flags }))
    // All 6 invalid/under-depth semis (AMD, NVDA, AVGO, INTC, MU, MRVL) are rejected; COHR takes the open semi slot at default +15bp.
    expect(res.map((c) => c.order.symbol)).toEqual(['MSFT', 'COHR', 'QQQ'])
    expect(res[0]!.tobUsd).toBeCloseTo(100.91 * 60, 6)

    // 2. maximumQuoteAgeMs: 0 rejects a quote even 1ns older than cutoffAt
    const zeroAge = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      observedAt: cutoffIso,
      maximumQuoteAgeMs: 0,
      ret30Bps: { QQQ: 30, AMD: 100, MSFT: 90 },
      quoteEventAt: { AMD: oneNsOlder },
    })
    expect(
      Result.getOrThrow(xenonEntryOrdersWithFeatures(zeroAge, { featureFlags: flags })).map((c) => c.order.symbol),
    ).not.toContain('AMD')

    // 3. Negative or NaN maximumQuoteAgeMs fails closed
    for (const badAge of [-1, Number.NaN]) {
      const badAgeObs = makeObservation({
        minute: 180,
        protocol: candidateJevProtocolV60Document,
        observedAt: cutoffIso,
        maximumQuoteAgeMs: badAge,
        ret30Bps: { QQQ: 30, AMD: 100, MSFT: 90 },
      })
      expect(Result.getOrThrow(xenonEntryOrdersWithFeatures(badAgeObs, { featureFlags: flags }))).toEqual([])
    }

    // 4. Omitted manifest.maximumQuoteAgeMs falls back to protocol.maximumQuoteAgeMs (10_000ms)
    const fallbackAgeObs = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      protocolMaxQuoteAgeMs: 10_000,
      observedAt: cutoffIso,
      ret30Bps: { QQQ: 30, AMD: 100, NVDA: 80, MSFT: 90 },
      quoteEventAt: { AMD: at(180, 0) }, // 61s old > 10s protocol cap
    })
    expect(
      Result.getOrThrow(xenonEntryOrdersWithFeatures(fallbackAgeObs, { featureFlags: flags })).map(
        (c) => c.order.symbol,
      ),
    ).toEqual(['MSFT', 'NVDA', 'QQQ'])

    // 5. Non-causal manifest (observedAt < rangeEndAt) fails loudly
    const nonCausal = makeObservation({
      minute: 180,
      protocol: candidateJevProtocolV60Document,
      observedAt: at(180, 59_000), // 1s before rangeEndAt = at(181)
      ret30Bps: { QQQ: 30, AMD: 100, MSFT: 90 },
    })
    expect(Result.isFailure(xenonEntryOrdersWithFeatures(nonCausal, { featureFlags: flags }))).toBe(true)
  })
})

const observedOnFlags = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true })

const makeTestFill = (input: {
  readonly fillId: string
  readonly accountId: string
  readonly symbol: string
  readonly side: OrderSide
  readonly shares: string
  readonly priceMicros: string
  readonly occurredAt: string
}): Fill => ({
  schemaVersion: legacyFillSchemaVersion,
  accountId: input.accountId,
  fillId: input.fillId,
  brokerOrderId: `order-${input.fillId}`,
  clientOrderId: `client-${input.fillId}`,
  symbol: input.symbol,
  side: input.side,
  quantityAtoms: (BigInt(input.shares) * quantityScale).toString(),
  priceAtoms: (BigInt(input.priceMicros) * 1_000n).toString(),
  feeMicros: '0',
  occurredAt: input.occurredAt,
})

const makeGrossWinNetLossFills = (input: {
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly accountId: string
  readonly openedAt: string
  readonly closedAt: string
  readonly suffix: string
}): readonly Fill[] => {
  const openSide = input.side === 'LONG' ? OrderSide.Buy : OrderSide.Sell
  const closeSide = input.side === 'LONG' ? OrderSide.Sell : OrderSide.Buy
  return [
    makeTestFill({
      fillId: `${input.suffix}-open`,
      accountId: input.accountId,
      symbol: input.symbol,
      side: openSide,
      shares: '100',
      priceMicros: input.side === 'LONG' ? '100000000' : '100001000',
      occurredAt: input.openedAt,
    }),
    makeTestFill({
      fillId: `${input.suffix}-close`,
      accountId: input.accountId,
      symbol: input.symbol,
      side: closeSide,
      shares: '100',
      priceMicros: input.side === 'LONG' ? '100001000' : '100000000',
      occurredAt: input.closedAt,
    }),
  ]
}

const makeE2eObservedFixture = (options: {
  readonly minute: number
  readonly retFor: (symbol: string) => number
  readonly protocolDocument?: typeof candidateJevProtocolV60Document | typeof candidateJevProtocolV59Document
  readonly shortAllowed?: boolean
  readonly omitShortEligibility?: boolean
  readonly mutateShortEligibility?: (
    base: NonNullable<ReturnType<typeof v59SessionFixture>['equityShortEligibility']>,
  ) => NonNullable<ReturnType<typeof v59SessionFixture>['equityShortEligibility']>
  readonly sessionStoppedSides?: readonly SessionStoppedSide[]
  readonly xenonFilledSymbols?: readonly string[]
  readonly heldPosition?: { readonly symbol: string; readonly side: 'LONG' | 'SHORT' }
  readonly quoteEventAt?: Readonly<Record<string, string>>
  readonly quoteIngestedAt?: Readonly<Record<string, string>>
  readonly attachTechnicalSymbol?: string
}) => {
  const { minute, retFor } = options
  const observedAt = at(minute + 1, 1_000)
  const origin = minute - (minute % 15) >= 45 && minute % 15 <= 2 ? minute - (minute % 15) : minute
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = basePortfolio.brokerState.account.accountId
  const positions =
    options.heldPosition === undefined
      ? []
      : (() => {
          const qty = (options.heldPosition.side === 'LONG' ? 10n : -10n) * quantityScale
          const price = 100_000_000n
          const mv = (qty * price) / quantityScale
          return [
            {
              schemaVersion: 'bayn.position.v2' as const,
              accountId,
              symbol: options.heldPosition.symbol,
              quantityAtoms: qty.toString(),
              averageEntryPriceMicros: price.toString(),
              costBasisMicros: mv.toString(),
              marketPriceMicros: price.toString(),
              marketValueMicros: mv.toString(),
              unrealizedPnlMicros: '0',
              observedAt,
            },
          ]
        })()
  const brokerStateBase = {
    ...basePortfolio.brokerState,
    positions,
    positionsObservedAt: observedAt,
    ordersObservedAt: observedAt,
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
      ...(options.sessionStoppedSides === undefined || options.sessionStoppedSides.length === 0
        ? {}
        : { sessionStoppedSides: [...options.sessionStoppedSides] }),
    }),
  )
  const { protocol, query } = nativeJevMarketInputs(
    JevPurpose.Entry,
    observedAt,
    options.protocolDocument ?? candidateJevProtocolV60Document,
  )
  const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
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
  const closeAtMinute = (symbol: string, t: number) => {
    if (origin === 1) {
      return t <= 0 ? 100 * (1 + (retFor(symbol) * 0.5) / 10_000) : 100 * (1 + retFor(symbol) / 10_000)
    }
    if (origin === 29) {
      if (t <= 1) return 100
      return 100 * (1 + (retFor(symbol) * ((t - 1) / 28)) / 10_000)
    }
    const startMin = Math.max(0, origin - 30)
    const span = Math.max(1, origin - startMin)
    const frac = t <= startMin ? 0 : Math.min(1, (t - startMin) / span)
    return 100 * (1 + (retFor(symbol) * frac) / 10_000)
  }
  const bars = raw.bars.map((bar) => {
    const t = Math.round((Date.parse(bar.eventAt) - startMs) / 60_000)
    const close = closeAtMinute(bar.symbol, t)
    const openPrice =
      origin === 1 && t === 0
        ? 100
        : origin === 1 && t === 1
          ? closeAtMinute(bar.symbol, 0)
          : origin === 29 && t <= 1
            ? 100
            : close * 0.9999
    return {
      ...bar,
      open: openPrice,
      high: Math.max(openPrice, close) * 1.0005,
      low: Math.min(openPrice, close) * 0.9995,
      close,
      volume: 2_000,
      vwap: close,
    }
  })
  const quotes = raw.quotes.map((quote) => {
    const close = closeAtMinute(quote.symbol, origin)
    return {
      ...quote,
      bidPrice: close - 0.01,
      askPrice: close + 0.01,
      bidSize: 500,
      askSize: 700,
      ...(options.quoteEventAt?.[quote.symbol] === undefined ? {} : { eventAt: options.quoteEventAt[quote.symbol]! }),
      ...(options.quoteIngestedAt?.[quote.symbol] === undefined
        ? {}
        : { ingestedAt: options.quoteIngestedAt[quote.symbol]! }),
    }
  })
  const trades = raw.trades.map((trade) => ({
    ...trade,
    price: closeAtMinute(trade.symbol, origin),
  }))
  const { cut, query: builtQuery, snapshot: baseSnapshot } = streamingFixtureFromRaw({ ...raw, bars, quotes, trades }, query)
  const snapshot =
    options.attachTechnicalSymbol === undefined
      ? baseSnapshot
      : (() => {
          const targetSymbol = options.attachTechnicalSymbol
          const rolling = baseSnapshot.manifest.streaming.features.find(
            (entry) => entry.value.material.symbol === targetSymbol,
          )
          if (rolling === undefined) {
            throw new Error(`Missing rolling fixture for ${targetSymbol}`)
          }
          const symbolBars = baseSnapshot.bars
            .filter((bar) => bar.symbol === targetSymbol)
            .toSorted((left, right) => left.eventAt.localeCompare(right.eventAt))
          const inputs = symbolBars.map((bar) => ({
            eventTimeNanos: String(BigInt(Date.parse(bar.eventAt)) * 1_000_000n),
            ingestionTimeNanos: String(BigInt(Date.parse(bar.ingestedAt)) * 1_000_000n),
            sourceTopic: bar.sourceTopic,
            sourcePartition: bar.sourcePartition,
            sourceOffset: bar.sourceOffset,
            contentHash: Result.getOrThrow(featureBarContentHash(bar)),
          }))
          const material = {
            ...technicalFixture.material,
            symbol: targetSymbol,
            universeId: builtQuery.universeId,
            universeSymbolHash: builtQuery.universeSymbolHash,
            sessionDate: builtQuery.sessionDate,
            windowStartMs: openMs,
            windowEndMs: Date.parse(builtQuery.rangeEndAt),
            inputs,
            values: {
              ema12PriceMicros: { status: TechnicalReadiness.Ready, value: '100200000' },
              ema26PriceMicros: { status: TechnicalReadiness.Ready, value: '99900000' },
              macdPriceMicros: { status: TechnicalReadiness.Ready, value: '300000' },
              macdSignalPriceMicros: { status: TechnicalReadiness.Ready, value: '200000' },
              macdHistogramPriceMicros: { status: TechnicalReadiness.Ready, value: '100000' },
              rsi14Micros: { status: TechnicalReadiness.Ready, value: '62000000' },
              bollingerMiddlePriceMicros: { status: TechnicalReadiness.Ready, value: '100000000' },
              bollingerUpperPriceMicros: { status: TechnicalReadiness.Ready, value: '100800000' },
              bollingerLowerPriceMicros: { status: TechnicalReadiness.Ready, value: '99600000' },
              weightedClose5mPriceMicros: { status: TechnicalReadiness.Ready, value: '100300000' },
              weightedCloseSessionPriceMicros: { status: TechnicalReadiness.Ready, value: '100100000' },
              vwap5mPriceMicros: { status: TechnicalReadiness.Ready, value: '100250000' },
              vwapSessionPriceMicros: { status: TechnicalReadiness.Ready, value: '99950000' },
              realizedVolatility60ReturnsPpm: { status: TechnicalReadiness.Ready, value: '1200' },
            },
          }
          const observedMs = Date.parse(builtQuery.observedAt)
          const feature = Result.getOrThrow(
            decodeTechnicalMarketFeature({
              material,
              featureId: Result.getOrThrow(canonicalHashV1Result(material)),
              producerRevision: 'observed-market-ablation-fixture',
              computedAtMs: observedMs,
            }),
          )
          const topic = 'torghut.technical-features.v1'
          const projection = incorporateMarketRecord(
            { ...cut.projection, technicalTopic: topic },
            { topic, partition: 0, offset: '0', value: JSON.stringify(feature) },
            {
              universeId: builtQuery.universeId,
              universeSymbolHash: builtQuery.universeSymbolHash,
              symbols: builtQuery.universe,
              topics: { ...builtQuery.sourceTopics, features: rolling.topic, technicalFeatures: topic },
            },
            observedMs,
          )
          return Result.getOrThrow(
            constructStreamingSnapshot(
              {
                projection,
                positions: [...cut.positions, { topic, partition: 0, offset: '1' }].sort((a, b) =>
                  a.topic.localeCompare(b.topic),
                ),
                bootstrap: {
                  ...cut.bootstrap,
                  partitions: [
                    ...cut.bootstrap.partitions,
                    { topic, partition: 0, logStartOffset: '0', startOffset: '0', endOffset: '1' },
                  ].sort((a, b) => a.topic.localeCompare(b.topic)),
                },
              },
              builtQuery,
            ),
          )
        })()
  const baseSession = v59SessionFixture(
    query.candidateSymbols,
    accountId,
    observedAt,
    openMs,
    options.shortAllowed ?? true,
    true,
  )
  const equityShortEligibility =
    options.omitShortEligibility === true
      ? undefined
      : options.mutateShortEligibility !== undefined
        ? options.mutateShortEligibility(baseSession.equityShortEligibility)
        : baseSession.equityShortEligibility
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      protocol,
      snapshot,
      xenonHistory: baseSession.xenonHistory,
      ...(equityShortEligibility === undefined ? {} : { equityShortEligibility }),
      ...(options.xenonFilledSymbols === undefined || options.xenonFilledSymbols.length === 0
        ? {}
        : { xenonFilledSymbols: [...options.xenonFilledSymbols] }),
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(observation.payload))
  return { snapshot, observation, owned, portfolio, protocol, accountId, observedAt }
}

const runObservedBatch = async (
  fixture: ReturnType<typeof makeE2eObservedFixture>,
  options?: JevTradingSignalOptions,
) => {
  const expiresAt = new Date(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs).toISOString()
  const prepared = Result.getOrThrow(
    prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, options),
  )
  const { plan } = prepared
  const calledSymbols: string[] = []
  const requestsBySymbol = new Map<string, V59XenonJevRequest>()
  const client = Layer.succeed(JevClient, {
    evaluate: (req) =>
      Effect.gen(function* () {
        const requestHash = Result.getOrThrow(canonicalHashV1Result(req))
        const stateSymbol = (req as { state?: Record<string, unknown> }).state?.['symbol']
        const symbol = typeof stateSymbol === 'string' ? stateSymbol : ''
        calledSymbols.push(symbol)
        const v59Req = req as V59XenonJevRequest
        const response = makeV59Response(v59Req)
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
        const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request))
        const v59Req = built.jevRequest as V59XenonJevRequest
        requestsBySymbol.set(candidate.symbol, v59Req)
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
        const response = makeV59Response(v59Req)
        calledSymbols.push(candidate.symbol)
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
    }).pipe(Effect.provide(env), Effect.provide(TestClock.layer())),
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
  return {
    plan,
    batchResult,
    calledSymbols,
    requestsBySymbol,
    evidence: {
      observation: fixture.observation.payload,
      batchPlan: JSON.parse(JSON.stringify(plan)) as typeof plan,
      batchResult,
      decidedAt,
    },
  }
}

describe('observed P2 peer replacement end-to-end through Jev', () => {
  const longRetFor = (symbol: string) =>
    symbol === 'AMD'
      ? 110
      : symbol === 'NVDA'
        ? 95
        : symbol === 'MSFT'
          ? 82
          : symbol === 'AMZN'
            ? 75
            : symbol === 'QQQ'
              ? 35
              : 15

  const shortRetFor = (symbol: string) => -longRetFor(symbol)

  test('adverse LONG reentry promotes next qualifying cluster peer through Jev and replays identically', async () => {
    const fixture = makeE2eObservedFixture({ minute: 180, retFor: longRetFor })
    const lossFills = makeGrossWinNetLossFills({
      symbol: 'AMD',
      side: 'LONG',
      accountId: fixture.accountId,
      openedAt: at(40),
      closedAt: at(90),
      suffix: 'obs-amd-loss',
    })
    const opts: JevTradingSignalOptions = { featureFlags: observedOnFlags, sessionFills: lossFills }
    const batch = await runObservedBatch(fixture, opts)
    const requested = batch.plan.candidates
      .filter((c) => c.status === JevCandidatePlanStatus.Requested)
      .map((c) => c.symbol)
    expect(requested).toEqual(['MSFT', 'NVDA', 'QQQ'])
    expect(batch.calledSymbols).not.toContain('AMD')
    const nvdaState = batch.requestsBySymbol.get('NVDA')?.state as {
      readonly candidate?: { readonly observedMarket?: unknown }
    }
    expect(nvdaState.candidate?.observedMarket).toBeDefined()

    const decision = Result.getOrThrow(decideJevEntry(batch.evidence, opts))
    expect(decision.selectedSymbols).toEqual(['NVDA'])

    const replayed = Result.getOrThrow(
      reproduceJevTradingSignalBatchEvidence(fixture.observation.payload, batch.evidence.batchPlan, opts),
    )
    expect(replayed.plan.batchId).toBe(batch.plan.batchId)

    // Opposite-side prior winning SHORT round trip blocks LONG reentry on AMD and promotes NVDA
    const oppWinOpts: JevTradingSignalOptions = {
      featureFlags: observedOnFlags,
      sessionClosedRoundTrips: [{ symbol: 'AMD', side: 'SHORT', netPnlMicros: '500000000', closedAt: at(90) }],
    }
    const oppBatch = await runObservedBatch(fixture, oppWinOpts)
    const oppRequested = oppBatch.plan.candidates
      .filter((c) => c.status === JevCandidatePlanStatus.Requested)
      .map((c) => c.symbol)
    expect(oppRequested).toEqual(['MSFT', 'NVDA', 'QQQ'])

    // Same-side prior winning LONG round trip still admits AMD
    const sameWinOpts: JevTradingSignalOptions = {
      featureFlags: observedOnFlags,
      sessionClosedRoundTrips: [{ symbol: 'AMD', side: 'LONG', netPnlMicros: '500000000', closedAt: at(90) }],
    }
    const sameBatch = await runObservedBatch(fixture, sameWinOpts)
    const sameRequested = sameBatch.plan.candidates
      .filter((c) => c.status === JevCandidatePlanStatus.Requested)
      .map((c) => c.symbol)
    expect(sameRequested).toEqual(['AMD', 'MSFT', 'QQQ'])
  })

  test('stopped side promotes next qualifying cluster peer on LONG and SHORT without blocking opposite side', async () => {
    const longStopped = makeE2eObservedFixture({
      minute: 180,
      retFor: longRetFor,
      sessionStoppedSides: [{ symbol: 'AMD', side: 'LONG', stoppedAt: at(120) }],
    })
    const longBatch = await runObservedBatch(longStopped, { featureFlags: observedOnFlags })
    expect(
      longBatch.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested).map((c) => c.symbol),
    ).toEqual(['MSFT', 'NVDA', 'QQQ'])
    const longDecision = Result.getOrThrow(decideJevEntry(longBatch.evidence, { featureFlags: observedOnFlags }))
    expect(longDecision.selectedSymbols).toEqual(['NVDA'])

    const shortStopped = makeE2eObservedFixture({
      minute: 180,
      retFor: shortRetFor,
      shortAllowed: true,
      sessionStoppedSides: [{ symbol: 'AMD', side: 'SHORT', stoppedAt: at(120) }],
    })
    const shortBatch = await runObservedBatch(shortStopped, { featureFlags: observedOnFlags })
    expect(
      shortBatch.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested).map((c) => c.symbol),
    ).toEqual(['MSFT', 'NVDA', 'QQQ'])
    const shortDecision = Result.getOrThrow(decideJevEntry(shortBatch.evidence, { featureFlags: observedOnFlags }))
    expect(shortDecision.selectedSymbols).toEqual(['NVDA'])
    expect(shortDecision.targetWeights['NVDA']!).toBeLessThan(0)

    // Opposite unstopped side (AMD stopped SHORT during LONG P2) must NOT be blocked
    const oppStopped = makeE2eObservedFixture({
      minute: 180,
      retFor: longRetFor,
      sessionStoppedSides: [{ symbol: 'AMD', side: 'SHORT', stoppedAt: at(120) }],
    })
    const oppBatch = await runObservedBatch(oppStopped, { featureFlags: observedOnFlags })
    expect(
      oppBatch.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested).map((c) => c.symbol),
    ).toEqual(['AMD', 'MSFT', 'QQQ'])
  })

  test('confirmed ineligible SHORT promotes peer while preflight remains undisqualified and final funding stays fail-closed', async () => {
    // 1. Before broker preflight (equityShortEligibility omitted) during regular session:
    //    do NOT disqualify SHORT leaders so runtime.ts can fetch broker preflight; funding stays fail-closed.
    const prePreflight = makeE2eObservedFixture({
      minute: 180,
      retFor: shortRetFor,
      omitShortEligibility: true,
    })
    const preOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(prePreflight.owned.verified, undefined, { featureFlags: observedOnFlags }),
    )
    const prePlanned = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(prePreflight.owned.verified, { ...preOpts, featureFlags: observedOnFlags }),
    )
    expect(prePlanned.map((c) => [c.order.symbol, c.order.side])).toEqual([
      ['AMD', 'SHORT'],
      ['MSFT', 'SHORT'],
      ['QQQ', 'SHORT'],
    ])
    const preBatch = await runObservedBatch(prePreflight, { featureFlags: observedOnFlags })
    const preDecision = Result.getOrThrow(decideJevEntry(preBatch.evidence, { featureFlags: observedOnFlags }))
    expect(preDecision.selectedSymbols).toEqual([])

    // 2. Outside regular session calendar (early close crossed by observedAt): SHORT disqualified even before preflight
    const earlyCloseAt = at(240)
    const afterCloseAt = at(240, 1_000)
    const earlyCalendar = {
      ...calendar,
      providerSessions: calendar.providerSessions.map((s) =>
        s.date === sessionDate ? { ...s, regularCloseAt: earlyCloseAt } : s,
      ),
      sessions: calendar.sessions.map((s) => (s.date === sessionDate ? { ...s, closeAt: earlyCloseAt } : s)),
    }
    const afterCloseObs = {
      ...prePreflight.owned.verified,
      snapshot: {
        ...prePreflight.owned.verified.snapshot,
        manifest: {
          ...prePreflight.owned.verified.snapshot.manifest,
          calendar: earlyCalendar,
          observedAt: afterCloseAt,
        },
        latestQuotes: Object.fromEntries(
          Object.entries(prePreflight.owned.verified.snapshot.latestQuotes).map(([sym, q]) => [
            sym,
            { ...q, eventAt: at(240, 500), ingestedAt: at(240, 500) },
          ]),
        ),
      },
    } as typeof prePreflight.owned.verified
    const afterCloseOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(afterCloseObs, undefined, { featureFlags: observedOnFlags }),
    )
    expect(afterCloseOpts.eligibleCandidate?.('AMD', 'SHORT')).toBe(false)
    expect(afterCloseOpts.eligibleCandidate?.('MSFT', 'SHORT')).toBe(false)
    expect(afterCloseOpts.eligibleCandidate?.('QQQ', 'SHORT')).toBe(false)

    // 3. After broker preflight: AMD confirmed not shortable/ETB, AVGO omitted (zero fabricated eligibility)
    const confirmedShort = makeE2eObservedFixture({
      minute: 180,
      retFor: (sym) => (sym === 'AVGO' ? -100 : shortRetFor(sym)),
      shortAllowed: true,
      mutateShortEligibility: (base) => {
        const next = { ...base }
        if (next['AMD'] !== undefined) {
          next['AMD'] = { ...next['AMD'], shortable: false, easyToBorrow: false }
        }
        delete next['AVGO']
        return next
      },
    })
    const postBatch = await runObservedBatch(confirmedShort, { featureFlags: observedOnFlags })
    const postRequested = postBatch.plan.candidates
      .filter((c) => c.status === JevCandidatePlanStatus.Requested)
      .map((c) => c.symbol)
    expect(postRequested).toEqual(['MSFT', 'NVDA', 'QQQ'])
    expect(postRequested).not.toContain('AMD')
    expect(postRequested).not.toContain('AVGO')

    const postDecision = Result.getOrThrow(decideJevEntry(postBatch.evidence, { featureFlags: observedOnFlags }))
    expect(postDecision.selectedSymbols).toEqual(['NVDA'])
    expect(postDecision.targetWeights['NVDA']!).toBeLessThan(0)

    const replayed = Result.getOrThrow(
      reproduceJevTradingSignalBatchEvidence(confirmedShort.observation.payload, postBatch.evidence.batchPlan, {
        featureFlags: observedOnFlags,
      }),
    )
    expect(replayed.plan.batchId).toBe(postBatch.plan.batchId)
  })

  test('never reopens held or filled names and respects pinned fills while replacing blocked sibling cluster peer', async () => {
    // 1. Grace continuation with AMD filled & held LONG, MSFT stopped LONG -> AMD stays pinned (never reopened),
    //    no second semi added, and AMZN replaces MSFT in MEGACAP_TECH through Jev.
    const graceFixture = makeE2eObservedFixture({
      minute: 181,
      retFor: longRetFor,
      xenonFilledSymbols: ['AMD'],
      heldPosition: { symbol: 'AMD', side: 'LONG' },
      sessionStoppedSides: [{ symbol: 'MSFT', side: 'LONG', stoppedAt: at(120) }],
    })
    const graceBatch = await runObservedBatch(graceFixture, { featureFlags: observedOnFlags })
    const graceRequested = graceBatch.plan.candidates
      .filter((c) => c.status === JevCandidatePlanStatus.Requested)
      .map((c) => c.symbol)
    expect(graceRequested).toEqual(['AMZN', 'QQQ'])
    expect(graceRequested).not.toContain('AMD')
    expect(graceRequested).not.toContain('NVDA')
    const amdCandidate = graceBatch.plan.candidates.find((c) => c.symbol === 'AMD')
    expect(amdCandidate?.status).toBe(JevCandidatePlanStatus.Excluded)
    if (amdCandidate?.status === JevCandidatePlanStatus.Excluded) {
      expect(amdCandidate.reason).toBe(JevEntryExclusion.ConcurrentPositionOccupied)
    }

    // 2. Direct planner check: same-window filled AMD with flat positions -> never reopens AMD, zero orders
    const flatFilledObs = makeObservation({
      minute: 181,
      protocol: candidateJevProtocolV60Document,
      ret30Bps: { QQQ: 35, AMD: 110, NVDA: 95, MSFT: 82 },
      xenonFilledSymbols: ['AMD'],
      positions: [],
    })
    expect(
      Result.getOrThrow(
        xenonEntryOrdersWithFeatures(flatFilledObs, { graceMinutes: 2, featureFlags: observedOnFlags }),
      ),
    ).toEqual([])

    // 3. End-to-end same-window early stop-out (flat positions, AMD stopped LONG at 180:30) -> excludes AMD and promotes NVDA
    const earlyStopOut = makeE2eObservedFixture({
      minute: 181,
      retFor: longRetFor,
      sessionStoppedSides: [{ symbol: 'AMD', side: 'LONG', stoppedAt: at(180, 30_000) }],
    })
    const earlyBatch = await runObservedBatch(earlyStopOut, { featureFlags: observedOnFlags })
    expect(
      earlyBatch.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested).map((c) => c.symbol),
    ).toEqual(['MSFT', 'NVDA', 'QQQ'])

    // 4. Unrelated held position (AAPL LONG, no filled symbols) -> zero orders, never reopens AAPL
    const unrelatedHeld = makeE2eObservedFixture({
      minute: 180,
      retFor: longRetFor,
      heldPosition: { symbol: 'AAPL', side: 'LONG' },
    })
    const unrelatedBatch = await runObservedBatch(unrelatedHeld, { featureFlags: observedOnFlags })
    expect(unrelatedBatch.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)).toEqual([])
  })
})

describe('V60 observedMarket across F1/F3/P2, technical ablation, and V59 controls', () => {
  const sleeveRetFor = (symbol: string) =>
    symbol === 'AMD'
      ? 110
      : symbol === 'NVDA'
        ? 95
        : symbol === 'MSFT'
          ? 82
          : symbol === 'AMZN'
            ? 75
            : symbol === 'QQQ'
              ? 35
              : 15

  test('delivers full observedMarket on V60 PAPER F1, F3, and P2 when xenonObservedRanking is true and omits it when false', async () => {
    const offFlags = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: false })
    const expectedTagPrefixes: readonly (readonly [number, readonly string[]])[] = [
      [1, ['F1_', 'F3_W1A_']],
      [29, ['F3_W1B_']],
      [180, ['P2_MID']],
    ]
    for (const [minute, allowedPrefixes] of expectedTagPrefixes) {
      const fixture = makeE2eObservedFixture({ minute, retFor: sleeveRetFor })
      const onOpts: JevTradingSignalOptions = { featureFlags: observedOnFlags }
      const offOpts: JevTradingSignalOptions = { featureFlags: offFlags }

      const onBatch = await runObservedBatch(fixture, onOpts)
      const onRequested = onBatch.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
      expect(onRequested.length).toBeGreaterThan(0)

      for (const candidate of onRequested) {
        if (candidate.status !== JevCandidatePlanStatus.Requested) continue
        const tag = (candidate.request.request.numericalState['xenonCandidate'] as { readonly tag?: string })?.tag ?? ''
        expect(allowedPrefixes.some((p) => tag.startsWith(p))).toBe(true)
        const req = onBatch.requestsBySymbol.get(candidate.symbol)!
        expect(lintV59XenonJevRequest(req)).toEqual([])
        const obs = (req.state.candidate as { readonly observedMarket?: ObservedMarket }).observedMarket
        expect(obs).toBeDefined()
        expect(Object.keys(obs!).sort()).toEqual(Object.keys(ObservedMarketSchema.fields).sort())
        const replayedReq = Result.getOrThrow(
          reproduceJevRequestFromObservation(candidate.request, fixture.observation.payload, onOpts),
        )
        expect(replayedReq.requestHash).toBe(candidate.request.requestHash)
      }
      const replayedBatch = Result.getOrThrow(
        reproduceJevTradingSignalBatchEvidence(fixture.observation.payload, onBatch.evidence.batchPlan, onOpts),
      )
      expect(replayedBatch.plan.batchId).toBe(onBatch.plan.batchId)

      const offBatch = await runObservedBatch(fixture, offOpts)
      const offRequested = offBatch.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
      expect(offRequested.length).toBeGreaterThan(0)
      for (const candidate of offRequested) {
        if (candidate.status !== JevCandidatePlanStatus.Requested) continue
        const req = offBatch.requestsBySymbol.get(candidate.symbol)!
        expect(req.state.candidate).not.toHaveProperty('observedMarket')
      }
    }
  })

  test('stripping streaming technical indicators changes V60 Jev request hashes and flips technicalAvailability to MISSING', async () => {
    const withTech = makeE2eObservedFixture({ minute: 180, retFor: sleeveRetFor, attachTechnicalSymbol: 'AMD' })
    const withoutTech = makeE2eObservedFixture({ minute: 180, retFor: sleeveRetFor })
    const opts: JevTradingSignalOptions = { featureFlags: observedOnFlags }

    const batchWith = await runObservedBatch(withTech, opts)
    const batchWithout = await runObservedBatch(withoutTech, opts)

    const withReq = batchWith.plan.candidates.find((c) => c.status === JevCandidatePlanStatus.Requested && c.symbol === 'AMD')
    const withoutReq = batchWithout.plan.candidates.find(
      (c) => c.status === JevCandidatePlanStatus.Requested && c.symbol === 'AMD',
    )
    expect(withReq?.status).toBe(JevCandidatePlanStatus.Requested)
    expect(withoutReq?.status).toBe(JevCandidatePlanStatus.Requested)
    if (withReq?.status !== JevCandidatePlanStatus.Requested || withoutReq?.status !== JevCandidatePlanStatus.Requested) {
      return
    }
    const builtWith = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(withReq.request.request))
    const builtWithout = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(withoutReq.request.request))
    const obsWith = (builtWith.jevRequest.state as { readonly candidate: { readonly observedMarket: ObservedMarket } })
      .candidate.observedMarket
    const obsWithout = (builtWithout.jevRequest.state as { readonly candidate: { readonly observedMarket: ObservedMarket } })
      .candidate.observedMarket

    expect(obsWith.technicalAvailability).toBe('COMPLETE')
    expect(obsWithout.technicalAvailability).toBe('MISSING')
    expect(obsWith.rsiRegime).toBe('FIRM')
    expect(obsWithout.rsiRegime).toBe('UNAVAILABLE')
    expect(builtWithout.jevRequestHash).not.toBe(builtWith.jevRequestHash)
    expect(
      Result.getOrThrow(
        reproduceJevTradingSignalBatchEvidence(withTech.observation.payload, batchWith.evidence.batchPlan, opts),
      ).plan.batchId,
    ).toBe(batchWith.plan.batchId)
    expect(
      Result.getOrThrow(
        reproduceJevTradingSignalBatchEvidence(withoutTech.observation.payload, batchWithout.evidence.batchPlan, opts),
      ).plan.batchId,
    ).toBe(batchWithout.plan.batchId)
  })

  test('V59 PAPER stays byte-identical with xenonObservedRanking toggled and rejects injected observedMarket', async () => {
    const offFlags = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: false })
    for (const minute of [1, 29, 180] as const) {
      const fixture = makeE2eObservedFixture({
        minute,
        retFor: sleeveRetFor,
        protocolDocument: candidateJevProtocolV59Document,
      })
      const offBatch = await runObservedBatch(fixture, { featureFlags: offFlags })
      const onBatch = await runObservedBatch(fixture, { featureFlags: observedOnFlags })
      expect(onBatch.plan.batchId).toBe(offBatch.plan.batchId)
      for (const candidate of onBatch.plan.candidates) {
        if (candidate.status !== JevCandidatePlanStatus.Requested) continue
        const offCandidate = offBatch.plan.candidates.find((c) => c.symbol === candidate.symbol)
        expect(offCandidate?.status).toBe(JevCandidatePlanStatus.Requested)
        if (offCandidate?.status !== JevCandidatePlanStatus.Requested) continue
        expect(candidate.request.requestHash).toBe(offCandidate.request.requestHash)
        const req = onBatch.requestsBySymbol.get(candidate.symbol)!
        expect(req.state.candidate).not.toHaveProperty('observedMarket')
        const onBuilt = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(candidate.request.request))
        const offBuilt = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(offCandidate.request.request))
        expect(onBuilt.jevRequestHash).toBe(offBuilt.jevRequestHash)
        expect(onBuilt.chartHash).toBe(offBuilt.chartHash)
        expect(onBuilt.policyHash).toBe(offBuilt.policyHash)
      }
    }

    // Injecting observedMarket into a V59 EntryInferenceMaterial fails closed
    const v60Fixture = makeE2eObservedFixture({ minute: 180, retFor: sleeveRetFor })
    const v60Batch = await runObservedBatch(v60Fixture, { featureFlags: observedOnFlags })
    const v60Req = v60Batch.plan.candidates.find((c) => c.status === JevCandidatePlanStatus.Requested)
    expect(v60Req?.status).toBe(JevCandidatePlanStatus.Requested)
    if (v60Req?.status === JevCandidatePlanStatus.Requested) {
      const injected = {
        ...v60Req.request.request,
        protocol: candidateJevProtocolV59Document,
      }
      expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(injected))).toBe(true)
    }
  })
})
