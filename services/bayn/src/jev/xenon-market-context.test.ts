import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { Result } from 'effect'

import { resolveBaynFeatureFlagsOverride } from '../feature-flags/catalog'
import { regularEquitySessions } from '../market-hours'
import { incorporateMarketRecord } from '../market-data/streaming/projection'
import { constructStreamingSnapshot } from '../market-data/streaming/snapshot'
import { WebullSession } from '../market-data/webull-contract'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { renderXenonCandidateChart } from './annotated-chart-renderer'
import type { VisualBar } from './chart-evidence'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { JevPurpose } from './portfolio'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document } from './protocol'
import { v59EquityPolicyHash, v60EquityPolicyHash } from './protocol-schema'
import { xenonV59RequestFromObservation } from './trading-signals'
import { equityMacroContext, type MacroContext } from './v47-equity-policy'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { v59SessionFixture } from './v59-xenon-cutover.test-support'
import {
  buildV59XenonJevRequest,
  lintV59XenonJevRequest,
  v59XenonJevPolicyHash,
  type XenonFeatureInputs,
} from './v59-xenon-jev-questions'
import { buildV59XenonJevRequestCompact } from './v59-xenon-prompt'
import { webullEntryContextPolicy, type WebullEntryContext } from './webull-entry-context'
import {
  WEBULL_IEX_CLOSE_ALIGNED_MAX_BPS,
  marketContextForCandidate,
  verifyXenonMarketContextAgainstEvidence,
  type XenonMarketContext,
} from './xenon-market-context'
import { xenonEntryOrdersWithFeatures } from './xenon-signals'

const { calendar, sessionDate } = streamingFixtureRequest()
const session = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!
const openMs = Date.parse(session.openAt)
const at = (minute: number, extraMs = 0) => new Date(openMs + minute * 60_000 + extraMs).toISOString()

const WINDOW_END_MS = openMs + 181 * 60_000
const WINDOW_START_AT = new Date(WINDOW_END_MS - 60_000).toISOString()
const WINDOW_END_AT = new Date(WINDOW_END_MS).toISOString()
const RECEIVED_AT = new Date(WINDOW_END_MS + 400).toISOString().replace(/\.(\d{3})Z$/, '.$1000000Z')
const AVAILABLE_AT = new Date(WINDOW_END_MS + 600).toISOString()
const OBSERVED_AT = new Date(WINDOW_END_MS + 1_000).toISOString()

const makeWebullContext = (
  overrides: Partial<NonNullable<WebullEntryContext>> = {},
): NonNullable<WebullEntryContext> => ({
  ...webullEntryContextPolicy,
  symbol: 'AMD',
  windowStartAt: WINDOW_START_AT,
  windowEndAt: WINDOW_END_AT,
  session: WebullSession.Regular,
  open: '100.00',
  high: '102.00',
  low: '99.50',
  close: '101.00',
  volume: '25000',
  receivedAt: RECEIVED_AT,
  availableAt: AVAILABLE_AT,
  availabilityLagMs: 600,
  ...overrides,
})

const makeSpyBars = (startCloseMicros: bigint, endCloseMicros: bigint) => [
  {
    symbol: 'SPY',
    barStartAt: new Date(WINDOW_END_MS - 6 * 60_000).toISOString(),
    closePriceMicros: startCloseMicros.toString(),
  },
  {
    symbol: 'SPY',
    barStartAt: new Date(WINDOW_END_MS - 1 * 60_000).toISOString(),
    closePriceMicros: endCloseMicros.toString(),
  },
]

const sampleBars: VisualBar[] = Array.from({ length: 30 }, (_, i) => {
  const open = 100 + i * 0.1
  const close = open + (i % 3 === 0 ? -0.05 : 0.15)
  return {
    minuteBeforeWindowEnd: 30 - i,
    open,
    high: Math.max(open, close) + 0.1,
    low: Math.min(open, close) - 0.1,
    close,
    volume: 12_000 + i * 100,
  }
})
const renderedChart = Result.getOrThrow(
  renderXenonCandidateChart(sampleBars, {
    referencePrice: sampleBars.at(-1)!.close,
    direction: 'LONG',
    stopPrice: sampleBars.at(-1)!.close * 0.985,
    stopBps: 150,
    lookbackStartIndex: 18,
    lookbackEndIndex: 29,
  }),
)

const makeFeatures = (overrides: Partial<XenonFeatureInputs> = {}): XenonFeatureInputs => ({
  symbol: 'AMD',
  tag: 'P2_MID_SEMI',
  side: 'LONG',
  rawSignalValue: 28,
  atr10Bps: 240,
  volScale: 1,
  dvol10Usd: 2_000_000_000,
  tobUsd: 45_000,
  spreadBps: 1.1,
  wideRecovered: false,
  stopBps: 150,
  ...overrides,
})

const webullTopic = 'dorvud.webull.raw.v1'

const makeWebullRecord = (
  endMs: number,
  offset: string,
  bar: {
    readonly symbol: string
    readonly session?: WebullSession
    readonly open: string
    readonly high: string
    readonly low: string
    readonly close: string
    readonly volume: string
  },
) => {
  const receivedAtMs = endMs + 400
  const bytes = Buffer.from(
    JSON.stringify({
      result: [
        {
          symbol: bar.symbol,
          delay_minutes: '0',
          result: [
            {
              time: new Date(endMs - 60_000).toISOString().replace('Z', '+0000'),
              trading_session: bar.session ?? WebullSession.Regular,
              open: bar.open,
              high: bar.high,
              low: bar.low,
              close: bar.close,
              volume: bar.volume,
            },
          ],
        },
      ],
    }),
  )
  return {
    topic: webullTopic,
    partition: 0,
    offset,
    timestampMs: receivedAtMs,
    value: JSON.stringify({
      version: 1,
      provider: 'webull',
      feed: 'nasdaq_basic',
      captureId: `9e8cfeb4-538f-42bd-b2bf-${offset.padStart(12, '0')}`,
      receivedAt: new Date(receivedAtMs).toISOString(),
      source: {
        type: 'http',
        endpoint: '/market-data/stocks/bars/list',
        requestedSymbols: [bar.symbol],
        requestBody: JSON.stringify({
          symbols: [bar.symbol],
          category: 'US_STOCK',
          timespan: 'M1',
          count: '5',
          real_time_required: true,
          trading_sessions: 'PRE,RTH,ATH',
          start_time: endMs - 300_000,
          end_time: endMs - 1,
        }),
      },
      payloadBase64: bytes.toString('base64'),
      payloadSha256: createHash('sha256').update(bytes).digest('hex'),
    }),
  }
}

const buildExecutableObservation = (options: {
  readonly protocol: typeof candidateJevProtocolV59Document | typeof candidateJevProtocolV60Document
  readonly webullBar?: {
    readonly session?: WebullSession
    readonly open: string
    readonly high: string
    readonly low: string
    readonly close: string
    readonly volume: string
  }
  readonly spyReturnBps?: number
  readonly includeSpy?: boolean
}) => {
  const minute = 180
  const endMs = openMs + (minute + 1) * 60_000
  const observedAt = at(minute + 1, 1_000)
  const portfolio = xenonOpeningPortfolioAt(observedAt)
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, options.protocol)
  const effectiveQuery = query
  const draft = nativeJevCycleDraft(protocol, calendar, portfolio.brokerState.account.accountId, 'a'.repeat(64))
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(effectiveQuery.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    effectiveQuery,
    perSymbol(() => 0.002),
    100,
    perSymbol(() => 10_000),
  )
  const startMs = Date.parse(effectiveQuery.rangeStartAt)
  const retFor = (symbol: string) =>
    symbol === 'SPY'
      ? (options.spyReturnBps ?? 0)
      : symbol === 'AMD'
        ? 95
        : symbol === 'MSFT'
          ? 85
          : symbol === 'QQQ'
            ? 35
            : symbol === 'NVDA'
              ? 2
              : 15
  const closeAtMinute = (symbol: string, t: number) => {
    if (symbol === 'SPY' && options.spyReturnBps !== undefined) {
      // Move SPY cleanly across the last 5 minutes (175 -> 180) so equityMacroContext sees the causal return.
      const frac = t <= 175 ? 0 : Math.min(1, (t - 175) / 5)
      return 100 * (1 + (options.spyReturnBps * frac) / 10_000)
    }
    const frac = t <= 150 ? 0 : Math.min(1, (t - 150) / 30)
    return 100 * (1 + (retFor(symbol) * frac) / 10_000)
  }
  const bars = raw.bars
    .filter((bar) => options.includeSpy !== false || bar.symbol !== 'SPY')
    .map((bar) => {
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
  const { cut } = streamingFixtureFromRaw({ ...raw, bars, quotes, trades }, effectiveQuery)
  let snapshotCut = cut
  if (options.webullBar !== undefined) {
    const source = cut.projection.sources.get(effectiveQuery.universeId)!
    const universe = { ...source, topics: { ...source.topics, webullBars: webullTopic } }
    const baseProjection = { ...cut.projection, webull: { ...cut.projection.webull, topic: webullTopic } }
    const projection = incorporateMarketRecord(
      baseProjection,
      makeWebullRecord(endMs, '0', { symbol: 'AMD', ...options.webullBar }),
      universe,
      endMs + 600,
    )
    const position = { topic: webullTopic, partition: 0, offset: '1' }
    snapshotCut = {
      ...cut,
      projection,
      positions: [...cut.positions, position].toSorted((a, b) => a.topic.localeCompare(b.topic)),
      bootstrap: {
        ...cut.bootstrap,
        partitions: [
          ...cut.bootstrap.partitions,
          { topic: webullTopic, partition: 0, logStartOffset: '0', startOffset: '0', endOffset: '1' },
        ].toSorted((a, b) => a.topic.localeCompare(b.topic)),
      },
    }
  }
  const snapshot = Result.getOrThrow(constructStreamingSnapshot(snapshotCut, effectiveQuery))
  const { xenonHistory, equityShortEligibility } = v59SessionFixture(
    effectiveQuery.candidateSymbols,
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
  return Result.getOrThrow(ownJevObservation(observation.payload))
}

describe('marketContextForCandidate', () => {
  const macroRising = Result.getOrThrow(equityMacroContext(makeSpyBars(100_000_000n, 100_200_000n), OBSERVED_AT))
  const macroFlat = Result.getOrThrow(equityMacroContext(makeSpyBars(100_000_000n, 100_000_000n), OBSERVED_AT))
  const macroUnavailable = Result.getOrThrow(equityMacroContext([], OBSERVED_AT))

  test('computes direction-aware Webull bar direction strictly relative to Webull own open', () => {
    // Webull closes UP vs its own open (100.50 -> 100.80) while IEX closed DOWN (101.00 -> 100.80).
    // If IEX open were substituted, Webull would wrongly look down/flat instead of up.
    const webullContext = makeWebullContext({
      open: '100.50',
      high: '100.90',
      low: '100.40',
      close: '100.80',
    })
    const base = {
      symbol: 'AMD',
      windowEndAt: WINDOW_END_AT,
      observedAt: OBSERVED_AT,
      iexLastBarAtMs: WINDOW_END_MS - 60_000,
      iexLastOpenMicros: 101_000_000n,
      iexLastCloseMicros: 100_800_000n,
      webullContext,
      macro: macroRising,
    }
    expect(marketContextForCandidate({ ...base, side: 'LONG' })).toEqual({
      webullBarDirection: 'FAVORABLE',
      webullCloseVsIex: 'ALIGNED',
      webullBarAgreement: 'OPPOSES',
      benchmarkRegime: 'STRONG_TAILWIND',
    })
    expect(marketContextForCandidate({ ...base, side: 'SHORT' })).toEqual({
      webullBarDirection: 'ADVERSE',
      webullCloseVsIex: 'ALIGNED',
      webullBarAgreement: 'OPPOSES',
      benchmarkRegime: 'STRONG_HEADWIND',
    })
  })

  test('uses exact BigDecimal math at the 5 bps Webull-vs-IEX close boundary including high-precision decimals', () => {
    expect(WEBULL_IEX_CLOSE_ALIGNED_MAX_BPS).toBe(5n)
    const iexCloseMicros = 100_000_000n
    const base = {
      symbol: 'AMD',
      side: 'LONG' as const,
      windowEndAt: WINDOW_END_AT,
      observedAt: OBSERVED_AT,
      iexLastBarAtMs: WINDOW_END_MS - 60_000,
      iexLastOpenMicros: 99_900_000n,
      iexLastCloseMicros: iexCloseMicros,
      macro: macroFlat,
    }
    // Exactly +5 bps (100.05 vs 100.00) -> ALIGNED
    expect(
      marketContextForCandidate({
        ...base,
        webullContext: makeWebullContext({ open: '100.00', high: '100.10', low: '99.90', close: '100.05' }),
      }).webullCloseVsIex,
    ).toBe('ALIGNED')

    // Strictly above +5 bps with 18-digit Webull decimal -> FAVORABLE_DIVERGENCE for LONG, ADVERSE_DIVERGENCE for SHORT
    const slightlyAbove = makeWebullContext({
      open: '100.00',
      high: '100.10',
      low: '99.90',
      close: '100.050000000000000001',
    })
    expect(marketContextForCandidate({ ...base, webullContext: slightlyAbove }).webullCloseVsIex).toBe(
      'FAVORABLE_DIVERGENCE',
    )
    expect(marketContextForCandidate({ ...base, side: 'SHORT', webullContext: slightlyAbove }).webullCloseVsIex).toBe(
      'ADVERSE_DIVERGENCE',
    )

    // Strictly below -5 bps -> ADVERSE_DIVERGENCE for LONG, FAVORABLE_DIVERGENCE for SHORT
    const slightlyBelow = makeWebullContext({
      open: '100.00',
      high: '100.05',
      low: '99.90',
      close: '99.949999999999999999',
    })
    expect(marketContextForCandidate({ ...base, webullContext: slightlyBelow }).webullCloseVsIex).toBe(
      'ADVERSE_DIVERGENCE',
    )
    expect(marketContextForCandidate({ ...base, side: 'SHORT', webullContext: slightlyBelow }).webullCloseVsIex).toBe(
      'FAVORABLE_DIVERGENCE',
    )
  })

  test('classifies bar direction agreement as AGREES, MIXED, or OPPOSES', () => {
    const base = {
      symbol: 'AMD',
      side: 'LONG' as const,
      windowEndAt: WINDOW_END_AT,
      observedAt: OBSERVED_AT,
      iexLastBarAtMs: WINDOW_END_MS - 60_000,
      iexLastOpenMicros: 100_000_000n,
      iexLastCloseMicros: 100_100_000n,
      macro: macroFlat,
    }
    expect(
      marketContextForCandidate({
        ...base,
        webullContext: makeWebullContext({ open: '100.00', high: '100.20', low: '99.90', close: '100.10' }),
      }).webullBarAgreement,
    ).toBe('AGREES')
    expect(
      marketContextForCandidate({
        ...base,
        webullContext: makeWebullContext({ open: '100.00', high: '100.20', low: '99.90', close: '100.00' }),
      }).webullBarAgreement,
    ).toBe('MIXED')
    expect(
      marketContextForCandidate({
        ...base,
        webullContext: makeWebullContext({ open: '100.00', high: '100.20', low: '99.80', close: '99.90' }),
      }).webullBarAgreement,
    ).toBe('OPPOSES')
  })

  test('distinguishes missing or invalid macro from NEUTRAL', () => {
    const base = {
      symbol: 'AMD',
      side: 'LONG' as const,
      windowEndAt: WINDOW_END_AT,
      observedAt: OBSERVED_AT,
      iexLastBarAtMs: WINDOW_END_MS - 60_000,
      iexLastOpenMicros: 100_000_000n,
      iexLastCloseMicros: 100_100_000n,
      webullContext: null,
    }
    expect(marketContextForCandidate({ ...base, macro: macroFlat }).benchmarkRegime).toBe('NEUTRAL')
    expect(marketContextForCandidate({ ...base, macro: macroUnavailable }).benchmarkRegime).toBe('UNAVAILABLE')
    expect(marketContextForCandidate({ ...base, macro: undefined }).benchmarkRegime).toBe('UNAVAILABLE')
    const inconsistentMacro: MacroContext = {
      long: { regime: 'STRONG_TAILWIND', multiplierBps: 10_000 },
      short: { regime: 'NEUTRAL', multiplierBps: 10_000 },
    }
    expect(marketContextForCandidate({ ...base, macro: inconsistentMacro }).benchmarkRegime).toBe('UNAVAILABLE')
  })

  test('fails closed to UNAVAILABLE on bad sessions, stale windows, clock violations, mismatches, and corrupt OHLC', () => {
    const base = {
      symbol: 'AMD',
      side: 'LONG' as const,
      windowEndAt: WINDOW_END_AT,
      observedAt: OBSERVED_AT,
      iexLastBarAtMs: WINDOW_END_MS - 60_000,
      iexLastOpenMicros: 100_000_000n,
      iexLastCloseMicros: 100_100_000n,
      macro: macroRising,
    }
    const unavailableWebull = {
      webullBarDirection: 'UNAVAILABLE',
      webullCloseVsIex: 'UNAVAILABLE',
      webullBarAgreement: 'UNAVAILABLE',
      benchmarkRegime: 'STRONG_TAILWIND',
    } as const

    for (const webullContext of [
      null,
      undefined,
      makeWebullContext({ session: WebullSession.Pre }),
      makeWebullContext({ session: WebullSession.After }),
      makeWebullContext({ symbol: 'NVDA' }),
      makeWebullContext({ windowEndAt: new Date(WINDOW_END_MS - 60_000).toISOString() }),
      makeWebullContext({
        availableAt: new Date(WINDOW_END_MS + 1_500).toISOString(),
        availabilityLagMs: 1_500,
      }),
      makeWebullContext({
        availableAt: new Date(WINDOW_END_MS + 10_001).toISOString(),
        availabilityLagMs: 10_001,
      }),
      makeWebullContext({
        availableAt: new Date(WINDOW_END_MS - 1).toISOString(),
        availabilityLagMs: -1,
      }),
      makeWebullContext({ low: '105.00', high: '101.00' }),
    ]) {
      expect(marketContextForCandidate({ ...base, webullContext })).toEqual(unavailableWebull)
    }

    // Stale observedAt in the next minute also rejects Webull bar.
    expect(
      marketContextForCandidate({
        ...base,
        observedAt: new Date(WINDOW_END_MS + 60_000).toISOString(),
        webullContext: makeWebullContext(),
      }),
    ).toEqual(unavailableWebull)

    // IEX minute gap keeps Webull own direction but blanks IEX comparisons.
    expect(
      marketContextForCandidate({
        ...base,
        iexLastBarAtMs: WINDOW_END_MS - 120_000,
        webullContext: makeWebullContext({ open: '100.00', high: '101.50', low: '99.90', close: '101.00' }),
      }),
    ).toEqual({
      webullBarDirection: 'FAVORABLE',
      webullCloseVsIex: 'UNAVAILABLE',
      webullBarAgreement: 'UNAVAILABLE',
      benchmarkRegime: 'STRONG_TAILWIND',
    })
  })
})

describe('compact Jev request, lint, byte overhead, and hash preservation', () => {
  test('marketContext changes serialized request bytes, stays under 300 extra bytes, passes lint, and preserves hashes', () => {
    expect(v59XenonJevPolicyHash).toBe('77966361055af0a1a3a24c7ae9d03dcb9d06cc3e491d2efde128e062e67cfda4')
    expect(v59EquityPolicyHash).toBe('4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89')
    expect(v60EquityPolicyHash).toBe('0322b0522f28b6f8650d7a309367d5563939147a588918e1319c40fc98bc42bc')

    const baseFeatures = makeFeatures()
    const baselineCompact = Result.getOrThrow(
      buildV59XenonJevRequestCompact({
        features: baseFeatures,
        pngBase64: renderedChart.dataBase64,
        pngHash: renderedChart.pngHash,
      }),
    )
    const baselineFull = Result.getOrThrow(
      buildV59XenonJevRequest({
        features: baseFeatures,
        pngBase64: renderedChart.dataBase64,
        pngHash: renderedChart.pngHash,
      }),
    )
    expect(baselineCompact.request.state.candidate).not.toHaveProperty('marketContext')
    expect(baselineCompact.requestHash).toBe(baselineFull.requestHash)

    const worstCase: XenonMarketContext = {
      webullBarDirection: 'UNAVAILABLE',
      webullCloseVsIex: 'FAVORABLE_DIVERGENCE',
      webullBarAgreement: 'UNAVAILABLE',
      benchmarkRegime: 'STRONG_TAILWIND',
    }
    const withCtxCompact = Result.getOrThrow(
      buildV59XenonJevRequestCompact({
        features: { ...baseFeatures, marketContext: worstCase },
        pngBase64: renderedChart.dataBase64,
        pngHash: renderedChart.pngHash,
      }),
    )
    const extraBytes =
      Buffer.byteLength(JSON.stringify(withCtxCompact.request), 'utf8') -
      Buffer.byteLength(JSON.stringify(baselineCompact.request), 'utf8')
    expect(extraBytes).toBeGreaterThan(0)
    expect(extraBytes).toBeLessThan(300)
    expect(withCtxCompact.requestHash).not.toBe(baselineCompact.requestHash)
    expect(withCtxCompact.request.questions).toEqual(baselineCompact.request.questions)
    expect(withCtxCompact.request.assets).toEqual(baselineCompact.request.assets)

    // Every enum literal value must pass single-stage jaggedness lint cleanly.
    const directions = ['FAVORABLE', 'FLAT', 'ADVERSE', 'UNAVAILABLE'] as const
    const divergences = ['ALIGNED', 'FAVORABLE_DIVERGENCE', 'ADVERSE_DIVERGENCE', 'UNAVAILABLE'] as const
    const agreements = ['AGREES', 'MIXED', 'OPPOSES', 'UNAVAILABLE'] as const
    const regimes = [
      'STRONG_TAILWIND',
      'MILD_TAILWIND',
      'NEUTRAL',
      'MILD_HEADWIND',
      'STRONG_HEADWIND',
      'UNAVAILABLE',
    ] as const
    for (const [i, benchmarkRegime] of regimes.entries()) {
      const marketContext: XenonMarketContext = {
        webullBarDirection: directions[i % directions.length]!,
        webullCloseVsIex: divergences[i % divergences.length]!,
        webullBarAgreement: agreements[i % agreements.length]!,
        benchmarkRegime,
      }
      const prepared = Result.getOrThrow(
        buildV59XenonJevRequest({
          features: { ...baseFeatures, marketContext },
          pngBase64: renderedChart.dataBase64,
          pngHash: renderedChart.pngHash,
        }),
      )
      expect(lintV59XenonJevRequest(prepared.request)).toEqual([])
    }
  })
})

describe('executable V60 PAPER observed selection wiring', () => {
  const onFlags = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true })
  const offFlags = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: false })

  test('Webull and macro changes alter actual executable V60 observed Jev request bytes without changing chart or policy', () => {
    const withWebullAndMacro = buildExecutableObservation({
      protocol: candidateJevProtocolV60Document,
      spyReturnBps: 20,
      webullBar: { open: '100.00', high: '102.00', low: '99.50', close: '101.50', volume: '25000' },
    })
    const withOpposingWebull = buildExecutableObservation({
      protocol: candidateJevProtocolV60Document,
      spyReturnBps: -20,
      webullBar: { open: '101.50', high: '102.00', low: '99.50', close: '100.00', volume: '25000' },
    })
    const withMissingContext = buildExecutableObservation({
      protocol: candidateJevProtocolV60Document,
      includeSpy: false,
    })
    const withPreSession = buildExecutableObservation({
      protocol: candidateJevProtocolV60Document,
      spyReturnBps: 20,
      webullBar: {
        session: WebullSession.Pre,
        open: '100.00',
        high: '102.00',
        low: '99.50',
        close: '101.50',
        volume: '25000',
      },
    })

    const buildAmd = (owned: ReturnType<typeof buildExecutableObservation>) => {
      const contexts = Result.getOrThrow(
        xenonEntryOrdersWithFeatures(owned.verified, { graceMinutes: 2, featureFlags: onFlags }),
      )
      const amdCtx = contexts.find((entry) => entry.order.symbol === 'AMD')!
      const entryInput = Result.getOrThrow(xenonV59RequestFromObservation(owned.verified, amdCtx))
      return {
        entryInput,
        built: Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(entryInput.input)),
      }
    }

    const r1 = buildAmd(withWebullAndMacro)
    const r2 = buildAmd(withOpposingWebull)
    const rMissing = buildAmd(withMissingContext)
    const rPre = buildAmd(withPreSession)

    const ctx1 = (r1.built.jevRequest.state as { candidate: { marketContext: XenonMarketContext } }).candidate
      .marketContext
    const ctx2 = (r2.built.jevRequest.state as { candidate: { marketContext: XenonMarketContext } }).candidate
      .marketContext
    const ctxMissing = (rMissing.built.jevRequest.state as { candidate: { marketContext: XenonMarketContext } })
      .candidate.marketContext
    const ctxPre = (rPre.built.jevRequest.state as { candidate: { marketContext: XenonMarketContext } }).candidate
      .marketContext

    expect(ctx1).toEqual({
      webullBarDirection: 'FAVORABLE',
      webullCloseVsIex: 'FAVORABLE_DIVERGENCE',
      webullBarAgreement: 'AGREES',
      benchmarkRegime: 'STRONG_TAILWIND',
    })
    expect(ctx2).toEqual({
      webullBarDirection: 'ADVERSE',
      webullCloseVsIex: 'ADVERSE_DIVERGENCE',
      webullBarAgreement: 'OPPOSES',
      benchmarkRegime: 'STRONG_HEADWIND',
    })
    expect(ctxMissing).toEqual({
      webullBarDirection: 'UNAVAILABLE',
      webullCloseVsIex: 'UNAVAILABLE',
      webullBarAgreement: 'UNAVAILABLE',
      benchmarkRegime: 'UNAVAILABLE',
    })
    expect(ctxPre).toEqual({
      webullBarDirection: 'UNAVAILABLE',
      webullCloseVsIex: 'UNAVAILABLE',
      webullBarAgreement: 'UNAVAILABLE',
      benchmarkRegime: 'STRONG_TAILWIND',
    })

    expect(JSON.stringify(r1.built.jevRequest)).not.toBe(JSON.stringify(r2.built.jevRequest))
    expect(r1.built.jevRequestHash).not.toBe(r2.built.jevRequestHash)
    expect(r1.built.jevRequestHash).not.toBe(rMissing.built.jevRequestHash)
    expect(r1.built.chartHash).toBe(rMissing.built.chartHash)
    expect(r1.built.policyHash).toBe(rMissing.built.policyHash)
    expect(r1.built.jevRequest.questions).toEqual(rMissing.built.jevRequest.questions)
    expect(r1.built.jevRequest.assets).toEqual(rMissing.built.jevRequest.assets)

    // Flag OFF on V60 omits marketContext completely.
    const offContexts = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(withWebullAndMacro.verified, { graceMinutes: 2, featureFlags: offFlags }),
    )
    expect(offContexts.length).toBeGreaterThan(0)
    const offInput = Result.getOrThrow(xenonV59RequestFromObservation(withWebullAndMacro.verified, offContexts[0]!))
    const offBuilt = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(offInput.input))
    expect((offBuilt.jevRequest.state as { candidate: Record<string, unknown> }).candidate).not.toHaveProperty(
      'marketContext',
    )

    // V59 protocol with flag ON also omits marketContext completely.
    const v59Obs = buildExecutableObservation({
      protocol: candidateJevProtocolV59Document,
      spyReturnBps: 20,
      webullBar: { open: '100.00', high: '102.00', low: '99.50', close: '101.50', volume: '25000' },
    })
    const v59Contexts = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(v59Obs.verified, { graceMinutes: 2, featureFlags: onFlags }),
    )
    expect(v59Contexts.length).toBeGreaterThan(0)
    const v59Input = Result.getOrThrow(xenonV59RequestFromObservation(v59Obs.verified, v59Contexts[0]!))
    const v59Built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(v59Input.input))
    expect((v59Built.jevRequest.state as { candidate: Record<string, unknown> }).candidate).not.toHaveProperty(
      'marketContext',
    )
  })

  test('fails closed on tampered marketContext, wrong protocol, or non-P2_MID tag', () => {
    const valid = buildExecutableObservation({
      protocol: candidateJevProtocolV60Document,
      spyReturnBps: 20,
      webullBar: { open: '100.00', high: '102.00', low: '99.50', close: '101.50', volume: '25000' },
    })
    const amdCtx = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(valid.verified, { graceMinutes: 2, featureFlags: onFlags }),
    ).find((entry) => entry.order.symbol === 'AMD')!
    const baseInput = Result.getOrThrow(xenonV59RequestFromObservation(valid.verified, amdCtx)).input
    const clone = () => {
      const copy = structuredClone(baseInput) as unknown as {
        protocol: typeof baseInput.protocol
        numericalState: {
          webullContext: unknown
          macro: unknown
          xenonCandidate: {
            tag: string
            featureInputs: {
              tag: string
              observedMarket?: unknown
              marketContext: {
                webullBarDirection: XenonMarketContext['webullBarDirection']
                webullCloseVsIex: XenonMarketContext['webullCloseVsIex']
                webullBarAgreement: XenonMarketContext['webullBarAgreement']
                benchmarkRegime: XenonMarketContext['benchmarkRegime']
              }
            }
          }
        }
      }
      return copy
    }
    const buildMutated = (copy: ReturnType<typeof clone>) =>
      buildV59XenonJevRequestFromEntryInput(copy as unknown as typeof baseInput)

    // Wrong protocol (V59) — delete observedMarket so marketContext guard itself is exercised.
    const wrongProto = clone()
    wrongProto.protocol = candidateJevProtocolV59Document
    delete wrongProto.numericalState.xenonCandidate.featureInputs.observedMarket
    const wrongProtoRes = buildMutated(wrongProto)
    expect(Result.isFailure(wrongProtoRes)).toBe(true)
    if (Result.isFailure(wrongProtoRes)) {
      expect(wrongProtoRes.failure.message).toContain('Market context facts require a v60 rolling entry')
    }

    // Non-P2_MID tag — delete observedMarket so marketContext guard itself is exercised.
    const wrongTag = clone()
    wrongTag.numericalState.xenonCandidate.tag = 'F1_DIR_SEMI'
    wrongTag.numericalState.xenonCandidate.featureInputs.tag = 'F1_DIR_SEMI'
    delete wrongTag.numericalState.xenonCandidate.featureInputs.observedMarket
    const wrongTagRes = buildMutated(wrongTag)
    expect(Result.isFailure(wrongTagRes)).toBe(true)
    if (Result.isFailure(wrongTagRes)) {
      expect(wrongTagRes.failure.message).toContain('Market context facts require a v60 rolling entry')
    }

    // Tampered Webull claim when webullContext is null
    const nullWebull = clone()
    nullWebull.numericalState.webullContext = null
    expect(Result.isFailure(buildMutated(nullWebull))).toBe(true)

    // Tampered webullBarDirection disagreeing with webullContext
    const wrongDir = clone()
    wrongDir.numericalState.xenonCandidate.featureInputs.marketContext.webullBarDirection = 'ADVERSE'
    expect(Result.isFailure(buildMutated(wrongDir))).toBe(true)

    // Tampered benchmarkRegime disagreeing with macro
    const wrongMacro = clone()
    wrongMacro.numericalState.xenonCandidate.featureInputs.marketContext.benchmarkRegime = 'STRONG_HEADWIND'
    expect(Result.isFailure(buildMutated(wrongMacro))).toBe(true)

    // Standalone verifier rejects inconsistent UNAVAILABLE pairing
    expect(
      verifyXenonMarketContextAgainstEvidence({
        marketContext: {
          webullBarDirection: 'FAVORABLE',
          webullCloseVsIex: 'ALIGNED',
          webullBarAgreement: 'UNAVAILABLE',
          benchmarkRegime: 'STRONG_TAILWIND',
        },
        side: 'LONG',
        symbol: 'AMD',
        windowEndAt: WINDOW_END_AT,
        observedAt: OBSERVED_AT,
        webullContext: makeWebullContext(),
        macro: Result.getOrThrow(equityMacroContext(makeSpyBars(100_000_000n, 100_200_000n), OBSERVED_AT)),
      }),
    ).toBe(false)
  })
})
