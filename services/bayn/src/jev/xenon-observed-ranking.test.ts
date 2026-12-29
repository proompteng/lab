import { describe, expect, test } from 'bun:test'
import { Clock, Effect, Layer, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { OrderSide, type Fill } from '../execution/contracts'
import { legacyFillSchemaVersion } from '../execution/legacy-wire'
import { isV60PaperXenonProtocol } from './xenon-rolling-flags'
import { resolveBaynFeatureFlagsOverride } from '../feature-flags/catalog'
import { canonicalHashV1Result } from '../hash'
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
  reproduceJevTradingSignalBatchEvidence,
  resolveXenonV59LiveSignalOptions,
  xenonV59RequestFromObservation,
  type JevTradingSignalOptions,
} from './trading-signals'
import { v52CandidateSymbols } from './v47-equity-policy'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import type { V59XenonJevRequest } from './v59-xenon-jev-questions'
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
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, candidateJevProtocolV60Document)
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
    const startMin = origin - 30
    const frac = t <= startMin ? 0 : Math.min(1, (t - startMin) / 30)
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
  const { snapshot } = streamingFixtureFromRaw({ ...raw, bars, quotes, trades }, query)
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
      Result.getOrThrow(xenonEntryOrdersWithFeatures(flatFilledObs, { graceMinutes: 2, featureFlags: observedOnFlags })),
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
