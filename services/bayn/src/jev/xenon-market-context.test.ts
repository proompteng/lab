import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { IsoDateSchema } from '../schemas'
import { WebullSession } from '../market-data/webull-contract'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document } from './protocol'
import { v59EquityPolicyHash, v60EquityPolicyHash } from './protocol-schema'
import { equityMacroContext, type MacroContext } from './v47-equity-policy'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { buildV59XenonJevRequest, lintV59XenonJevRequest, v59XenonJevPolicyHash } from './v59-xenon-jev-questions'
import { buildV59XenonJevRequestCompact } from './v59-xenon-prompt'
import { webullEntryContextPolicy, type WebullEntryContext } from './webull-entry-context'
import {
  WEBULL_IEX_CLOSE_ALIGNED_MAX_BPS,
  marketContextForCandidate,
  sessionMarketContext,
  type XenonMarketContext,
} from './xenon-market-context'
import {
  DEFAULT_OBSERVED_RET_FOR,
  withObservedWebullBar,
  buildObservedCandidateRequest,
  makeObservedEntryFixture,
  makeXenonFeatureInputs,
  sampleXenonChart,
  xenonTestSession,
} from './xenon-observed.test-support'
import { OBSERVED_OFF_FLAGS, OBSERVED_ON_FLAGS } from './xenon-risk.test-support'

const { openMs } = xenonTestSession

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
}) =>
  makeObservedEntryFixture({
    protocolDocument: options.protocol,
    ...(options.includeSpy === false ? { filterBars: (bar) => bar.symbol !== 'SPY' } : {}),
    closeAtMinute: (symbol, t) => {
      if (symbol === 'SPY' && options.spyReturnBps !== undefined) {
        const frac = t <= 175 ? 0 : Math.min(1, (t - 175) / 5)
        return 100 * (1 + (options.spyReturnBps * frac) / 10_000)
      }
      const frac = t <= 150 ? 0 : Math.min(1, (t - 150) / 30)
      const ret = symbol === 'SPY' ? (options.spyReturnBps ?? 0) : DEFAULT_OBSERVED_RET_FOR(symbol)
      return 100 * (1 + (ret * frac) / 10_000)
    },
    ...(options.webullBar === undefined
      ? {}
      : { patchCut: withObservedWebullBar({ symbol: 'AMD', ...options.webullBar }) }),
  }).owned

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
      makeWebullContext({
        receivedAt: OBSERVED_AT.replace('Z', '000001Z'),
        availableAt: OBSERVED_AT,
        availabilityLagMs: 1000,
      }),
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

  test('fails closed to UNAVAILABLE on split-scale mismatches, intra-bar jumps, out-of-session RTH labels, and delayed receipts', () => {
    const base = {
      symbol: 'AMD',
      windowEndAt: WINDOW_END_AT,
      observedAt: OBSERVED_AT,
      iexLastBarAtMs: WINDOW_END_MS - 60_000,
      iexLastOpenMicros: 100_000_000n,
      iexLastCloseMicros: 100_100_000n,
      iexLastVolume: 2_000,
      macro: macroRising,
    }
    const unavailableLong = {
      webullBarDirection: 'UNAVAILABLE',
      webullCloseVsIex: 'UNAVAILABLE',
      webullBarAgreement: 'UNAVAILABLE',
      benchmarkRegime: 'STRONG_TAILWIND',
    } as const
    const unavailableShort = {
      webullBarDirection: 'UNAVAILABLE',
      webullCloseVsIex: 'UNAVAILABLE',
      webullBarAgreement: 'UNAVAILABLE',
      benchmarkRegime: 'STRONG_HEADWIND',
    } as const

    for (const webullContext of [
      // 2:1 forward split mismatch
      makeWebullContext({ open: '50.00', high: '50.10', low: '49.90', close: '50.05' }),
      // 1:2 reverse split mismatch
      makeWebullContext({ open: '200.00', high: '200.20', low: '199.80', close: '200.10' }),
      // Intra-bar split jump
      makeWebullContext({ open: '200.00', high: '200.00', low: '100.00', close: '100.10' }),
    ]) {
      expect(marketContextForCandidate({ ...base, side: 'LONG', webullContext })).toEqual(unavailableLong)
      expect(marketContextForCandidate({ ...base, side: 'SHORT', webullContext })).toEqual(unavailableShort)
    }

    // Exact 20% boundary vs 100.00 IEX close/open
    const atBoundary = { ...base, iexLastOpenMicros: 100_000_000n, iexLastCloseMicros: 100_000_000n }
    for (const webullContext of [
      makeWebullContext({ open: '80.00', high: '80.00', low: '80.00', close: '80.00' }),
      makeWebullContext({ open: '125.00', high: '125.00', low: '125.00', close: '125.00' }),
    ]) {
      expect(marketContextForCandidate({ ...atBoundary, side: 'LONG', webullContext })).toEqual(unavailableLong)
      expect(marketContextForCandidate({ ...atBoundary, side: 'SHORT', webullContext })).toEqual(unavailableShort)
    }
    const justInside = makeWebullContext({
      open: '80.000000000000000001',
      high: '80.000000000000000001',
      low: '80.000000000000000001',
      close: '80.000000000000000001',
    })
    expect(marketContextForCandidate({ ...atBoundary, side: 'LONG', webullContext: justInside })).toEqual({
      webullBarDirection: 'FLAT',
      webullCloseVsIex: 'ADVERSE_DIVERGENCE',
      webullBarAgreement: 'AGREES',
      benchmarkRegime: 'STRONG_TAILWIND',
    })
    expect(marketContextForCandidate({ ...atBoundary, side: 'SHORT', webullContext: justInside })).toEqual({
      webullBarDirection: 'FLAT',
      webullCloseVsIex: 'FAVORABLE_DIVERGENCE',
      webullBarAgreement: 'AGREES',
      benchmarkRegime: 'STRONG_HEADWIND',
    })

    // Split mismatch and intra-bar jump fail closed even when IEX minute is zero-volume or missing.
    expect(
      marketContextForCandidate({
        ...base,
        side: 'LONG',
        iexLastVolume: 0,
        webullContext: makeWebullContext({ open: '50.00', high: '50.10', low: '49.90', close: '50.05' }),
      }),
    ).toEqual(unavailableLong)
    expect(
      marketContextForCandidate({
        ...base,
        side: 'SHORT',
        iexLastBarAtMs: WINDOW_END_MS - 120_000,
        webullContext: makeWebullContext({ open: '200.00', high: '200.00', low: '100.00', close: '100.10' }),
      }),
    ).toEqual(unavailableShort)

    // Out-of-session bars mislabeled as RTH (09:29 ET premarket and 16:00 ET after-hours).
    const preEndMs = openMs
    const postEndMs = Date.parse(xenonTestSession.session.closeAt) + 60_000
    for (const endMs of [preEndMs, postEndMs]) {
      const windowEndAt = new Date(endMs).toISOString()
      const observedAt = new Date(endMs + 1_000).toISOString()
      const mislabeled = makeWebullContext({
        windowStartAt: new Date(endMs - 60_000).toISOString(),
        windowEndAt,
        session: WebullSession.Regular,
        receivedAt: new Date(endMs + 400).toISOString().replace(/\.(\d{3})Z$/, '.$1000000Z'),
        availableAt: new Date(endMs + 600).toISOString(),
        availabilityLagMs: 600,
      })
      expect(
        marketContextForCandidate({
          ...base,
          side: 'LONG',
          windowEndAt,
          observedAt,
          iexLastBarAtMs: endMs - 60_000,
          webullContext: mislabeled,
        }),
      ).toEqual(unavailableLong)
    }

    // Delayed collector receipt (> 10s) masked by lagging consumer clock (availableAt <= 10s, observedAt = +15s).
    const delayedObservedAt = new Date(WINDOW_END_MS + 15_000).toISOString()
    const delayedWebull = makeWebullContext({
      receivedAt: new Date(WINDOW_END_MS + 10_001).toISOString().replace(/\.(\d{3})Z$/, '.$1000000Z'),
      availableAt: new Date(WINDOW_END_MS + 9_500).toISOString(),
      availabilityLagMs: 9_500,
    })
    expect(
      marketContextForCandidate({
        ...base,
        side: 'LONG',
        observedAt: delayedObservedAt,
        webullContext: delayedWebull,
      }),
    ).toEqual(unavailableLong)
  })
})

describe('compact Jev request, lint, byte overhead, and hash preservation', () => {
  test('marketContext changes serialized request bytes, stays under 300 extra bytes, passes lint, and preserves hashes', () => {
    expect(v59XenonJevPolicyHash).toBe('77966361055af0a1a3a24c7ae9d03dcb9d06cc3e491d2efde128e062e67cfda4')
    expect(v59EquityPolicyHash).toBe('4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89')
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')

    const baseFeatures = makeXenonFeatureInputs()
    const baselineCompact = Result.getOrThrow(
      buildV59XenonJevRequestCompact({
        features: baseFeatures,
        pngBase64: sampleXenonChart.dataBase64,
        pngHash: sampleXenonChart.pngHash,
      }),
    )
    const baselineFull = Result.getOrThrow(
      buildV59XenonJevRequest({
        features: baseFeatures,
        pngBase64: sampleXenonChart.dataBase64,
        pngHash: sampleXenonChart.pngHash,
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
        pngBase64: sampleXenonChart.dataBase64,
        pngHash: sampleXenonChart.pngHash,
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
          pngBase64: sampleXenonChart.dataBase64,
          pngHash: sampleXenonChart.pngHash,
        }),
      )
      expect(lintV59XenonJevRequest(prepared.request)).toEqual([])
    }
  })
})

describe('executable V60 PAPER observed selection wiring', () => {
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

    const r1 = buildObservedCandidateRequest(withWebullAndMacro.verified, OBSERVED_ON_FLAGS, 'AMD')
    const r2 = buildObservedCandidateRequest(withOpposingWebull.verified, OBSERVED_ON_FLAGS, 'AMD')
    const rMissing = buildObservedCandidateRequest(withMissingContext.verified, OBSERVED_ON_FLAGS, 'AMD')
    const rPre = buildObservedCandidateRequest(withPreSession.verified, OBSERVED_ON_FLAGS, 'AMD')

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

    const offResult = buildObservedCandidateRequest(withWebullAndMacro.verified, OBSERVED_OFF_FLAGS)
    expect(offResult.contexts.length).toBeGreaterThan(0)
    expect((offResult.built.jevRequest.state as { candidate: Record<string, unknown> }).candidate).not.toHaveProperty(
      'marketContext',
    )

    const v59Obs = buildExecutableObservation({
      protocol: candidateJevProtocolV59Document,
      spyReturnBps: 20,
      webullBar: { open: '100.00', high: '102.00', low: '99.50', close: '101.50', volume: '25000' },
    })
    const v59Result = buildObservedCandidateRequest(v59Obs.verified, OBSERVED_ON_FLAGS)
    expect(v59Result.contexts.length).toBeGreaterThan(0)
    expect((v59Result.built.jevRequest.state as { candidate: Record<string, unknown> }).candidate).not.toHaveProperty(
      'marketContext',
    )
  })

  test('fails closed on tampered marketContext, wrong protocol, or missing observations', () => {
    const valid = buildExecutableObservation({
      protocol: candidateJevProtocolV60Document,
      spyReturnBps: 20,
      webullBar: { open: '100.00', high: '102.00', low: '99.50', close: '101.50', volume: '25000' },
    })
    const baseInput = buildObservedCandidateRequest(valid.verified, OBSERVED_ON_FLAGS, 'AMD').entryInput.input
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
      expect(wrongProtoRes.failure.message).toContain('Market context requires an observed V60 PAPER entry')
    }

    // Supplemental context never stands alone.
    const missingObserved = clone()
    delete missingObserved.numericalState.xenonCandidate.featureInputs.observedMarket
    const missingObservedRes = buildMutated(missingObserved)
    expect(Result.isFailure(missingObservedRes)).toBe(true)
    if (Result.isFailure(missingObservedRes)) {
      expect(missingObservedRes.failure.message).toContain('Market context requires an observed V60 PAPER entry')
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

    const mismatched = clone()
    mismatched.numericalState.xenonCandidate.featureInputs.marketContext.webullBarAgreement = 'UNAVAILABLE'
    expect(Result.isFailure(buildMutated(mismatched))).toBe(true)
  })
})

test('overnight divergence compares returns at the exact visible open, excluding gaps and discontinuities', () => {
  const market = {
    webullBarDirection: 'UNAVAILABLE',
    webullCloseVsIex: 'UNAVAILABLE',
    webullBarAgreement: 'UNAVAILABLE',
    benchmarkRegime: 'NEUTRAL',
  } as const
  const prior = { sessionDate: Schema.decodeUnknownSync(IsoDateSchema)('2026-12-28'), open: 100, close: 110 }
  const first = { minuteBeforeWindowEnd: 61, volume: 400, open: 121 }
  const read = (opening = first, date = '2026-12-29') => sessionMarketContext(market, prior, opening, 60, date)
  expect(read().overnightVsPriorIntraday).toBe('EQUAL')
  expect(read({ ...first, open: 120.99 }).overnightVsPriorIntraday).toBe('LOWER')
  expect(read({ ...first, open: 121.01 }).overnightVsPriorIntraday).toBe('HIGHER')
  expect(read({ ...first, volume: 0 })).toEqual(market)
  expect(read({ ...first, minuteBeforeWindowEnd: 60 })).toEqual(market)
  expect(read({ ...first, open: 132 })).toEqual(market)
  expect(read(first, '2026-12-28')).toEqual(market)
  expect(sessionMarketContext(market, { ...prior, open: 55 }, first, 60, '2026-12-29')).toEqual(market)
})
