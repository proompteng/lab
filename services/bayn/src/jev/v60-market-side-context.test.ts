import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { Result } from 'effect'

import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { incorporateMarketRecord } from '../market-data/streaming/projection'
import { WebullSession } from '../market-data/webull-contract'
import { JevCandidatePlanStatus } from './batch'
import { decideJevEntry } from './decision'
import { prepareEntryInferenceInput } from './entry-inference-input'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document } from './protocol'
import { v59EquityPolicyHash, v60EquityPolicyHash } from './protocol-schema'
import { xenonV59RequestFromObservation } from './trading-signals'
import { equityMacroContext } from './v47-equity-policy'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { lintV59XenonJevRequest, v59XenonJevCompletePolicyHash, v59XenonJevPolicyHash } from './v59-xenon-jev-questions'
import { webullEntryContextPolicy, type WebullEntryContext } from './webull-entry-context'
import {
  isObservedWebullContext,
  marketContextForCandidate,
  observedEquityMacroContext,
  type XenonMarketContext,
} from './xenon-market-context'
import {
  DEFAULT_OBSERVED_RET_FOR,
  attachStreamingTopicToCut,
  buildObservedCandidateRequest,
  makeObservedEntryFixture,
  prepareObservedBatchRequests,
  withObservedWebullBar,
  xenonTestSession,
  type ObservedEntryFixtureOptions,
  type RawFixtureBar,
} from './xenon-observed.test-support'
import { OBSERVED_OFF_FLAGS, OBSERVED_ON_FLAGS } from './xenon-risk.test-support'
import { captureObservedWire, captureXenonWire } from './xenon-wire.test-support'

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

const extendedCalendar = (close: string) => {
  const date = xenonTestSession.sessionDate
  return Result.getOrThrow(
    normalizeMarketCalendarResult([{ date, session_open: '0400', session_close: '2000', open: '09:30', close }], {
      start: date,
      end: date,
    }),
  )
}

const makeBar = (base: RawFixtureBar, t: number, open: number, close: number, volume = 2_000): RawFixtureBar => ({
  ...base,
  open,
  high: Math.max(open, close) * 1.0005,
  low: Math.min(open, close) * 0.9995,
  close,
  volume,
  vwap: close,
  eventAt: xenonTestSession.at(t),
})

const marketContextFromSnapshot = (
  verified: ReturnType<typeof makeObservedEntryFixture>['owned']['verified'],
  snapshot: ReturnType<typeof makeObservedEntryFixture>['owned']['verified']['snapshot'],
  symbol = 'AMD',
): XenonMarketContext => {
  const { context } = buildObservedCandidateRequest(verified, OBSERVED_ON_FLAGS, symbol)
  const entry = Result.getOrThrow(xenonV59RequestFromObservation({ ...verified, snapshot }, context))
  const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(entry.input))
  return built.jevRequest.state.candidate.marketContext!
}

const admitObservedWire = async (fixture: ReturnType<typeof makeObservedEntryFixture>) => {
  const { prepared, plan } = prepareObservedBatchRequests(fixture, { featureFlags: OBSERVED_ON_FLAGS })
  const { bodies, outcome } = await captureXenonWire(prepared)
  const batchResult = Result.getOrThrow(outcome).result!
  const target = Result.getOrThrow(
    decideJevEntry(
      {
        observation: fixture.observation.payload,
        batchPlan: plan,
        batchResult,
        decidedAt: batchResult.completedAt,
      },
      { featureFlags: OBSERVED_ON_FLAGS },
    ),
  )
  return { prepared, plan, batchResult, bodies, target }
}

describe('V60 observed SPY macro and Webull point-in-time invariants', () => {
  test('never falls back to a stale t-1 SPY bar when the latest completed SPY bar is missing, late, non-final, or foreign', () => {
    const fixture = makeObservedEntryFixture({
      minute: 180,
      closeAtMinute: (symbol, t) => {
        if (symbol === 'SPY') {
          if (t < 175) return 100
          // Strong move up through t=179 (+20bp), so a stale t-1 fallback wrongly yields STRONG_TAILWIND.
          if (t <= 179) return 100 * (1 + (20 * (t - 175)) / 4 / 10_000)
          return 100 * (1 + 20 / 10_000)
        }
        const frac = t <= 150 ? 0 : Math.min(1, (t - 150) / 30)
        return 100 * (1 + (DEFAULT_OBSERVED_RET_FOR(symbol) * frac) / 10_000)
      },
    })
    const { verified } = fixture.owned
    expect(marketContextFromSnapshot(verified, verified.snapshot).benchmarkRegime).toBe('STRONG_TAILWIND')

    const missingEnd = {
      ...verified.snapshot,
      bars: verified.snapshot.bars.filter((bar) => !(bar.symbol === 'SPY' && bar.eventAt === xenonTestSession.at(180))),
    }
    expect(marketContextFromSnapshot(verified, missingEnd).benchmarkRegime).toBe('UNAVAILABLE')

    const replaceEndSpy = (patch: Partial<(typeof verified.snapshot.bars)[number]>) => ({
      ...verified.snapshot,
      bars: verified.snapshot.bars.map((bar) =>
        bar.symbol === 'SPY' && bar.eventAt === xenonTestSession.at(180) ? { ...bar, ...patch } : bar,
      ),
    })
    expect(
      marketContextFromSnapshot(verified, replaceEndSpy({ ingestedAt: verified.observedAt.replace('Z', '000001Z') }))
        .benchmarkRegime,
    ).toBe('UNAVAILABLE')
    expect(
      marketContextFromSnapshot(verified, replaceEndSpy({ universeSymbolHash: '0'.repeat(64) })).benchmarkRegime,
    ).toBe('UNAVAILABLE')
    expect(marketContextFromSnapshot(verified, replaceEndSpy({ final: false })).benchmarkRegime).toBe('UNAVAILABLE')
  })

  test('never stretches the 5-minute SPY horizon across a missing anchor bar to invert a reversal', () => {
    const fixture = makeObservedEntryFixture({
      minute: 180,
      closeAtMinute: (symbol, t) => {
        if (symbol === 'SPY') {
          if (t < 170) return 100
          // +30bp from t=170..175, then -18bp reversal from t=175..180.
          // True 5m return (175->180) is -17.95bp (STRONG_HEADWIND for LONG).
          // Stretched 10m return (170->180) is +12bp (MILD_TAILWIND for LONG) — sign inversion!
          if (t <= 175) return 100 * (1 + (30 * (t - 170)) / 5 / 10_000)
          return 100 * (1 + (30 - (18 * (t - 175)) / 5) / 10_000)
        }
        const frac = t <= 150 ? 0 : Math.min(1, (t - 150) / 30)
        return 100 * (1 + (DEFAULT_OBSERVED_RET_FOR(symbol) * frac) / 10_000)
      },
    })
    const { verified } = fixture.owned
    expect(marketContextFromSnapshot(verified, verified.snapshot).benchmarkRegime).toBe('STRONG_HEADWIND')

    const missingAnchor = {
      ...verified.snapshot,
      bars: verified.snapshot.bars.filter((bar) => !(bar.symbol === 'SPY' && bar.eventAt === xenonTestSession.at(175))),
    }
    expect(marketContextFromSnapshot(verified, missingAnchor).benchmarkRegime).toBe('UNAVAILABLE')

    const reversalGapMinutes = new Set([171, 172, 173, 174, 175].map((m) => xenonTestSession.at(m)))
    const stretchedReversal = {
      ...verified.snapshot,
      bars: verified.snapshot.bars.filter((bar) => !(bar.symbol === 'SPY' && reversalGapMinutes.has(bar.eventAt))),
    }
    expect(marketContextFromSnapshot(verified, stretchedReversal).benchmarkRegime).toBe('UNAVAILABLE')
  })

  test('fails closed to UNAVAILABLE on duplicate SPY bars at the same minute without failing the request', () => {
    const fixture = makeObservedEntryFixture({
      minute: 180,
      closeAtMinute: (symbol, t) => {
        if (symbol === 'SPY') {
          const frac = t <= 175 ? 0 : Math.min(1, (t - 175) / 5)
          return 100 * (1 + (20 * frac) / 10_000)
        }
        const frac = t <= 150 ? 0 : Math.min(1, (t - 150) / 30)
        return 100 * (1 + (DEFAULT_OBSERVED_RET_FOR(symbol) * frac) / 10_000)
      },
    })
    const { verified } = fixture.owned
    const endSpy = verified.snapshot.bars.find(
      (bar) => bar.symbol === 'SPY' && bar.eventAt === xenonTestSession.at(180),
    )!
    const duplicated = {
      ...verified.snapshot,
      bars: [...verified.snapshot.bars, { ...endSpy, close: 99, low: 98.9 }],
    }
    expect(marketContextFromSnapshot(verified, duplicated).benchmarkRegime).toBe('UNAVAILABLE')
  })

  test('rejects pre-close Webull receipts', () => {
    const macroRising = Result.getOrThrow(equityMacroContext(makeSpyBars(100_000_000n, 100_200_000n), OBSERVED_AT))
    const preCloseWebull = makeWebullContext({
      receivedAt: new Date(WINDOW_END_MS - 1).toISOString().replace(/\.(\d{3})Z$/, '.$1000000Z'),
      availableAt: WINDOW_END_AT,
      availabilityLagMs: 0,
    })
    expect(isObservedWebullContext(preCloseWebull, 'AMD', WINDOW_END_AT, OBSERVED_AT)).toBe(false)
    expect(
      marketContextForCandidate({
        symbol: 'AMD',
        side: 'LONG',
        windowEndAt: WINDOW_END_AT,
        observedAt: OBSERVED_AT,
        iexLastBarAtMs: WINDOW_END_MS - 60_000,
        iexLastOpenMicros: 100_000_000n,
        iexLastCloseMicros: 101_000_000n,
        iexLastVolume: 2_000,
        webullContext: preCloseWebull,
        macro: macroRising,
      }),
    ).toEqual({
      webullBarDirection: 'UNAVAILABLE',
      webullCloseVsIex: 'UNAVAILABLE',
      webullBarAgreement: 'UNAVAILABLE',
      benchmarkRegime: 'STRONG_TAILWIND',
    })
  })

  test('rejects zero-volume Webull or IEX bars and pre-close detached Webull receipts', async () => {
    const macroRising = Result.getOrThrow(equityMacroContext(makeSpyBars(100_000_000n, 100_200_000n), OBSERVED_AT))
    const zeroVolWebull = makeWebullContext({ volume: '0' })
    expect(
      marketContextForCandidate({
        symbol: 'AMD',
        side: 'LONG',
        windowEndAt: WINDOW_END_AT,
        observedAt: OBSERVED_AT,
        iexLastBarAtMs: WINDOW_END_MS - 60_000,
        iexLastOpenMicros: 100_000_000n,
        iexLastCloseMicros: 101_000_000n,
        iexLastVolume: 2_000,
        webullContext: zeroVolWebull,
        macro: macroRising,
      }),
    ).toEqual({
      webullBarDirection: 'UNAVAILABLE',
      webullCloseVsIex: 'UNAVAILABLE',
      webullBarAgreement: 'UNAVAILABLE',
      benchmarkRegime: 'STRONG_TAILWIND',
    })

    // Zero-volume IEX last bar keeps Webull own direction and benchmarkRegime, blanks IEX comparisons.
    expect(
      marketContextForCandidate({
        symbol: 'AMD',
        side: 'LONG',
        windowEndAt: WINDOW_END_AT,
        observedAt: OBSERVED_AT,
        iexLastBarAtMs: WINDOW_END_MS - 60_000,
        iexLastOpenMicros: 100_000_000n,
        iexLastCloseMicros: 101_000_000n,
        iexLastVolume: 0,
        webullContext: makeWebullContext(),
        macro: macroRising,
      }),
    ).toEqual({
      webullBarDirection: 'FAVORABLE',
      webullCloseVsIex: 'UNAVAILABLE',
      webullBarAgreement: 'UNAVAILABLE',
      benchmarkRegime: 'STRONG_TAILWIND',
    })

    // Zero-volume Webull bar on actual wire produces UNAVAILABLE Webull fields.
    const sentZeroWebull = await captureObservedWire({
      minute: 180,
      patchCut: withObservedWebullBar({
        symbol: 'AMD',
        open: '100.00',
        high: '102.00',
        low: '99.50',
        close: '101.50',
        volume: '0',
      }),
    })
    expect(sentZeroWebull.get('AMD')!.request.state.candidate.marketContext).toMatchObject({
      webullBarDirection: 'UNAVAILABLE',
      webullCloseVsIex: 'UNAVAILABLE',
      webullBarAgreement: 'UNAVAILABLE',
    })

    // Detached V60 input with pre-close Webull receipt fails closed.
    const valid = makeObservedEntryFixture({
      minute: 180,
      patchCut: withObservedWebullBar({
        symbol: 'AMD',
        open: '100.00',
        high: '102.00',
        low: '99.50',
        close: '101.50',
        volume: '25000',
      }),
    })
    const { entryInput } = buildObservedCandidateRequest(valid.owned.verified, OBSERVED_ON_FLAGS, 'AMD')
    const forgedPreClose = structuredClone(entryInput.input)
    const wb = forgedPreClose.numericalState['webullContext'] as Record<string, unknown>
    wb['receivedAt'] = new Date(Date.parse(String(wb['windowEndAt'])) - 1)
      .toISOString()
      .replace(/\.(\d{3})Z$/, '.$1000000Z')
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(forgedPreClose))).toBe(true)
    expect(Result.isFailure(prepareEntryInferenceInput(forgedPreClose))).toBe(true)
  })

  test('rejects forged non-UNAVAILABLE macro during opening window (signalMinute < 5)', () => {
    const opening = makeObservedEntryFixture({ minute: 1 })
    const { entryInput } = buildObservedCandidateRequest(opening.owned.verified, OBSERVED_ON_FLAGS, 'AMD')
    const baseXc = entryInput.input.numericalState['xenonCandidate'] as {
      readonly featureInputs: { readonly marketContext: XenonMarketContext }
    }
    const forged = {
      ...entryInput.input,
      numericalState: {
        ...entryInput.input.numericalState,
        macro: {
          long: { regime: 'STRONG_TAILWIND', multiplierBps: 10_000 },
          short: { regime: 'STRONG_HEADWIND', multiplierBps: 5_000 },
        },
        xenonCandidate: {
          ...baseXc,
          featureInputs: {
            ...baseXc.featureInputs,
            marketContext: { ...baseXc.featureInputs.marketContext, benchmarkRegime: 'STRONG_TAILWIND' },
          },
        },
      },
    }
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(forged))).toBe(true)
    expect(Result.isFailure(prepareEntryInferenceInput(forged))).toBe(true)
  })

  test('observedEquityMacroContext rejects stale observation clocks and out-of-session windows', () => {
    const fixture = makeObservedEntryFixture({
      minute: 180,
      closeAtMinute: (symbol, t) => {
        if (symbol === 'SPY') {
          const frac = t <= 175 ? 0 : Math.min(1, (t - 175) / 5)
          return 100 * (1 + (20 * frac) / 10_000)
        }
        const frac = t <= 150 ? 0 : Math.min(1, (t - 150) / 30)
        return 100 * (1 + (DEFAULT_OBSERVED_RET_FOR(symbol) * frac) / 10_000)
      },
    })
    const { snapshot } = fixture.owned.verified
    const spyBars = snapshot.bars.filter((bar) => bar.symbol === 'SPY')
    const baseInput = {
      bars: spyBars,
      source: snapshot.manifest,
      eligibleSymbols: new Set(snapshot.manifest.symbols),
      excludedSymbols: new Set<string>(),
      sessionOpenAt: xenonTestSession.session.openAt,
      sessionCloseAt: xenonTestSession.session.closeAt,
      rangeEndAt: snapshot.manifest.rangeEndAt,
      observedAt: snapshot.manifest.observedAt,
      minimumWatermarkLagMs: snapshot.manifest.minimumWatermarkLagMs,
    }
    expect(observedEquityMacroContext(baseInput).long.regime).toBe('STRONG_TAILWIND')
    expect(
      observedEquityMacroContext({
        ...baseInput,
        observedAt: new Date(Date.parse(baseInput.rangeEndAt) + 60_000 + baseInput.minimumWatermarkLagMs).toISOString(),
      }).long.regime,
    ).toBe('BENCHMARK_UNAVAILABLE')
    expect(
      observedEquityMacroContext({
        ...baseInput,
        observedAt: new Date(Date.parse(baseInput.rangeEndAt) - 1).toISOString(),
      }).long.regime,
    ).toBe('BENCHMARK_UNAVAILABLE')
    expect(
      observedEquityMacroContext({
        ...baseInput,
        sessionCloseAt: snapshot.manifest.rangeStartAt,
      }).long.regime,
    ).toBe('BENCHMARK_UNAVAILABLE')
  })
})

describe('end-to-end Jev wire orientation matrix', () => {
  test('bullish benchmark vs falling stock: SHORT sees STRONG_HEADWIND + FAVORABLE Webull, reversing LONG sees STRONG_TAILWIND + ADVERSE Webull', async () => {
    const shortFixture = makeObservedEntryFixture({
      minute: 180,
      closeAtMinute: (symbol, t) => {
        if (symbol === 'SPY') {
          const frac = t <= 175 ? 0 : Math.min(1, (t - 175) / 5)
          return 100 * (1 + (20 * frac) / 10_000)
        }
        const frac = t <= 150 ? 0 : Math.min(1, (t - 150) / 30)
        return 100 * (1 + (-DEFAULT_OBSERVED_RET_FOR(symbol) * frac) / 10_000)
      },
      transformBar: (bar, t) => {
        const ret =
          bar.symbol === 'SPY'
            ? t <= 175
              ? 0
              : (20 * Math.min(1, (t - 175) / 5)) / 10_000
            : (-DEFAULT_OBSERVED_RET_FOR(bar.symbol) * (t <= 150 ? 0 : Math.min(1, (t - 150) / 30))) / 10_000
        const close = 100 * (1 + ret)
        const open = bar.symbol === 'AMD' && t === 180 ? close * 1.0002 : close * 0.9999
        return makeBar(bar, t, open, close)
      },
      patchCut: withObservedWebullBar({
        symbol: 'AMD',
        open: '100.00',
        high: '100.10',
        low: '98.50',
        close: '98.80',
        volume: '25000',
      }),
    })
    const shortWire = await admitObservedWire(shortFixture)
    const amdShort = shortWire.prepared.plan.candidates.find((c) => c.symbol === 'AMD')!
    expect(amdShort.status).toBe(JevCandidatePlanStatus.Requested)
    if (amdShort.status === JevCandidatePlanStatus.Requested) {
      const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(amdShort.request.request))
      expect(lintV59XenonJevRequest(built.jevRequest)).toEqual([])
      expect(built.jevRequest.state.candidate.direction).toBe('SHORT')
      expect(built.jevRequest.state.candidate.marketContext).toEqual({
        webullBarDirection: 'FAVORABLE',
        webullCloseVsIex: 'FAVORABLE_DIVERGENCE',
        webullBarAgreement: 'AGREES',
        benchmarkRegime: 'STRONG_HEADWIND',
      })
    }
    expect(shortWire.target.selectedSymbols).toContain('AMD')

    const reversingLongSent = await captureObservedWire({
      minute: 180,
      closeAtMinute: (symbol, t) => {
        if (symbol === 'SPY') {
          const frac = t <= 175 ? 0 : Math.min(1, (t - 175) / 5)
          return 100 * (1 + (20 * frac) / 10_000)
        }
        const frac = t <= 150 ? 0 : Math.min(1, (t - 150) / 30)
        return 100 * (1 + (DEFAULT_OBSERVED_RET_FOR(symbol) * frac) / 10_000)
      },
      transformBar: (bar, t) => {
        if (bar.symbol === 'SPY') {
          const close = 100 * (1 + (t <= 175 ? 0 : (20 * Math.min(1, (t - 175) / 5)) / 10_000))
          return makeBar(bar, t, close * 0.9999, close)
        }
        const ret = DEFAULT_OBSERVED_RET_FOR(bar.symbol)
        const close = 100 * (1 + (ret * (t <= 150 ? 0 : Math.min(1, (t - 150) / 30))) / 10_000)
        if (bar.symbol === 'AMD' && t === 180) {
          return makeBar(bar, t, close * 1.0002, close * 0.9998)
        }
        return makeBar(bar, t, close * 0.9999, close)
      },
      patchCut: withObservedWebullBar({
        symbol: 'AMD',
        open: '101.20',
        high: '101.30',
        low: '100.70',
        close: '100.80',
        volume: '25000',
      }),
    })
    expect(reversingLongSent.get('AMD')!.request.state.candidate).toMatchObject({
      direction: 'LONG',
      marketContext: {
        webullBarDirection: 'ADVERSE',
        webullBarAgreement: 'AGREES',
        benchmarkRegime: 'STRONG_TAILWIND',
      },
    })
  })

  test('falling benchmark vs rising stock: LONG sees STRONG_HEADWIND + FAVORABLE Webull, reversing SHORT sees STRONG_TAILWIND + ADVERSE Webull', async () => {
    const longFixture = makeObservedEntryFixture({
      minute: 180,
      closeAtMinute: (symbol, t) => {
        if (symbol === 'SPY') {
          const frac = t <= 175 ? 0 : Math.min(1, (t - 175) / 5)
          return 100 * (1 + (-20 * frac) / 10_000)
        }
        const frac = t <= 150 ? 0 : Math.min(1, (t - 150) / 30)
        return 100 * (1 + (DEFAULT_OBSERVED_RET_FOR(symbol) * frac) / 10_000)
      },
      patchCut: withObservedWebullBar({
        symbol: 'AMD',
        open: '100.00',
        high: '102.00',
        low: '99.50',
        close: '101.50',
        volume: '25000',
      }),
    })
    const longWire = await admitObservedWire(longFixture)
    const amdLong = longWire.prepared.plan.candidates.find((c) => c.symbol === 'AMD')!
    expect(amdLong.status).toBe(JevCandidatePlanStatus.Requested)
    if (amdLong.status === JevCandidatePlanStatus.Requested) {
      const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(amdLong.request.request))
      expect(built.jevRequest.state.candidate.direction).toBe('LONG')
      expect(built.jevRequest.state.candidate.marketContext).toEqual({
        webullBarDirection: 'FAVORABLE',
        webullCloseVsIex: 'FAVORABLE_DIVERGENCE',
        webullBarAgreement: 'AGREES',
        benchmarkRegime: 'STRONG_HEADWIND',
      })
    }
    expect(longWire.target.selectedSymbols).toContain('AMD')

    const reversingShortSent = await captureObservedWire({
      minute: 180,
      closeAtMinute: (symbol, t) => {
        if (symbol === 'SPY') {
          const frac = t <= 175 ? 0 : Math.min(1, (t - 175) / 5)
          return 100 * (1 + (-20 * frac) / 10_000)
        }
        const frac = t <= 150 ? 0 : Math.min(1, (t - 150) / 30)
        return 100 * (1 + (-DEFAULT_OBSERVED_RET_FOR(symbol) * frac) / 10_000)
      },
      transformBar: (bar, t) => {
        if (bar.symbol === 'SPY') {
          const close = 100 * (1 + (t <= 175 ? 0 : (-20 * Math.min(1, (t - 175) / 5)) / 10_000))
          return makeBar(bar, t, close * 1.0001, close)
        }
        const ret = -DEFAULT_OBSERVED_RET_FOR(bar.symbol)
        const close = 100 * (1 + (ret * (t <= 150 ? 0 : Math.min(1, (t - 150) / 30))) / 10_000)
        if (bar.symbol === 'AMD' && t === 180) {
          return makeBar(bar, t, close * 0.9998, close * 1.0002)
        }
        return makeBar(bar, t, close * 1.0001, close)
      },
      patchCut: withObservedWebullBar({
        symbol: 'AMD',
        open: '98.80',
        high: '99.40',
        low: '98.70',
        close: '99.20',
        volume: '25000',
      }),
    })
    expect(reversingShortSent.get('AMD')!.request.state.candidate).toMatchObject({
      direction: 'SHORT',
      marketContext: {
        webullBarDirection: 'ADVERSE',
        webullBarAgreement: 'AGREES',
        benchmarkRegime: 'STRONG_TAILWIND',
      },
    })
  })

  test('true confirmations on both LONG and SHORT sides emit STRONG_TAILWIND, FAVORABLE, AGREES and pass admission', async () => {
    const longConfirm = makeObservedEntryFixture({
      minute: 180,
      closeAtMinute: (symbol, t) => {
        if (symbol === 'SPY') {
          const frac = t <= 175 ? 0 : Math.min(1, (t - 175) / 5)
          return 100 * (1 + (20 * frac) / 10_000)
        }
        const frac = t <= 150 ? 0 : Math.min(1, (t - 150) / 30)
        return 100 * (1 + (DEFAULT_OBSERVED_RET_FOR(symbol) * frac) / 10_000)
      },
      patchCut: withObservedWebullBar({
        symbol: 'AMD',
        open: '100.00',
        high: '102.00',
        low: '99.50',
        close: '101.50',
        volume: '25000',
      }),
    })
    const longResult = await admitObservedWire(longConfirm)
    expect(longResult.target.selectedSymbols).toContain('AMD')
    const amdLong = longResult.prepared.plan.candidates.find((c) => c.symbol === 'AMD')!
    if (amdLong.status !== JevCandidatePlanStatus.Requested) throw new Error('Expected AMD LONG request')
    expect(
      Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(amdLong.request.request)).jevRequest.state.candidate
        .marketContext,
    ).toEqual({
      webullBarDirection: 'FAVORABLE',
      webullCloseVsIex: 'FAVORABLE_DIVERGENCE',
      webullBarAgreement: 'AGREES',
      benchmarkRegime: 'STRONG_TAILWIND',
    })

    const shortConfirm = makeObservedEntryFixture({
      minute: 180,
      transformBar: (bar, t) => {
        const ret =
          bar.symbol === 'SPY'
            ? t <= 175
              ? 0
              : (-20 * Math.min(1, (t - 175) / 5)) / 10_000
            : (-DEFAULT_OBSERVED_RET_FOR(bar.symbol) * (t <= 150 ? 0 : Math.min(1, (t - 150) / 30))) / 10_000
        const close = 100 * (1 + ret)
        const open = bar.symbol === 'AMD' && t === 180 ? close * 1.0002 : close * 0.9999
        return makeBar(bar, t, open, close)
      },
      closeAtMinute: (symbol, t) => {
        if (symbol === 'SPY') {
          const frac = t <= 175 ? 0 : Math.min(1, (t - 175) / 5)
          return 100 * (1 + (-20 * frac) / 10_000)
        }
        const frac = t <= 150 ? 0 : Math.min(1, (t - 150) / 30)
        return 100 * (1 + (-DEFAULT_OBSERVED_RET_FOR(symbol) * frac) / 10_000)
      },
      patchCut: withObservedWebullBar({
        symbol: 'AMD',
        open: '100.00',
        high: '100.10',
        low: '98.50',
        close: '98.80',
        volume: '25000',
      }),
    })
    const shortResult = await admitObservedWire(shortConfirm)
    expect(shortResult.target.selectedSymbols).toContain('AMD')
    const amdShort = shortResult.prepared.plan.candidates.find((c) => c.symbol === 'AMD')!
    if (amdShort.status !== JevCandidatePlanStatus.Requested) throw new Error('Expected AMD SHORT request')
    expect(
      Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(amdShort.request.request)).jevRequest.state.candidate
        .marketContext,
    ).toEqual({
      webullBarDirection: 'FAVORABLE',
      webullCloseVsIex: 'FAVORABLE_DIVERGENCE',
      webullBarAgreement: 'AGREES',
      benchmarkRegime: 'STRONG_TAILWIND',
    })
  })

  test('opening minute 1 keeps benchmarkRegime UNAVAILABLE even with premarket SPY bars, while Webull orients per side', async () => {
    const calendar = extendedCalendar('16:00')
    const sent = await captureObservedWire({
      minute: 1,
      calendar,
      patchCut: withObservedWebullBar({
        symbol: 'AMD',
        open: '100.00',
        high: '101.20',
        low: '99.90',
        close: '101.00',
        volume: '15000',
      }),
    })
    expect(sent.get('AMD')!.request.state.candidate).toMatchObject({
      direction: 'LONG',
      marketContext: {
        webullBarDirection: 'FAVORABLE',
        benchmarkRegime: 'UNAVAILABLE',
      },
    })
    expect(sent.get('AAPL')!.request.state.candidate).toMatchObject({
      direction: 'SHORT',
      marketContext: {
        webullBarDirection: 'UNAVAILABLE',
        benchmarkRegime: 'UNAVAILABLE',
      },
    })
  })

  test('morning settle minute 29 orients contrarian F3_W1B_ETF against SPY 5m return', async () => {
    const sent = await captureObservedWire({
      minute: 29,
      closeAtMinute: (symbol, t) => {
        if (symbol === 'SPY') {
          if (t < 24) return 100
          return 100 * (1 + (20 * (t - 24)) / 5 / 10_000)
        }
        if (t <= 1) return 100
        return 100 * (1 + (DEFAULT_OBSERVED_RET_FOR(symbol) * ((t - 1) / 28)) / 10_000)
      },
    })
    const etf = sent.get('QQQ')!
    expect(etf.request.state.candidate.direction).toBe('SHORT')
    expect(etf.request.state.candidate.marketContext?.benchmarkRegime).toBe('STRONG_HEADWIND')
  })

  test('early close (09:30-13:00 inside 04:00-20:00 capture) binds regular-session SPY and Webull end to end', async () => {
    const calendar = extendedCalendar('13:00')
    const fixture = makeObservedEntryFixture({
      minute: 120,
      calendar,
      closeAtMinute: (symbol, t) => {
        if (symbol === 'SPY') {
          const frac = t <= 115 ? 0 : Math.min(1, (t - 115) / 5)
          return 100 * (1 + (20 * frac) / 10_000)
        }
        const frac = t <= 90 ? 0 : Math.min(1, (t - 90) / 30)
        return 100 * (1 + (DEFAULT_OBSERVED_RET_FOR(symbol) * frac) / 10_000)
      },
      patchCut: withObservedWebullBar({
        symbol: 'AMD',
        open: '100.00',
        high: '102.00',
        low: '99.50',
        close: '101.50',
        volume: '25000',
      }),
    })
    const result = await admitObservedWire(fixture)
    expect(result.target.selectedSymbols).toContain('AMD')
    const amd = result.prepared.plan.candidates.find((c) => c.symbol === 'AMD')!
    if (amd.status !== JevCandidatePlanStatus.Requested) throw new Error('Expected AMD request on early close')
    const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(amd.request.request))
    expect(lintV59XenonJevRequest(built.jevRequest)).toEqual([])
    expect(built.jevRequest.state.candidate.marketContext).toEqual({
      webullBarDirection: 'FAVORABLE',
      webullCloseVsIex: 'FAVORABLE_DIVERGENCE',
      webullBarAgreement: 'AGREES',
      benchmarkRegime: 'STRONG_TAILWIND',
    })
  })

  test('preserves all pinned V59/V60 hashes and leaves V59 and observed-off requests unchanged', () => {
    expect(v59XenonJevPolicyHash).toBe('77966361055af0a1a3a24c7ae9d03dcb9d06cc3e491d2efde128e062e67cfda4')
    expect(v59XenonJevCompletePolicyHash).toBe('0f4f4ea6c1de7484551bf1b27cce2c47bd86b0cbe322b124411eef6a9b17abcd')
    expect(v59EquityPolicyHash).toBe('4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89')
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')

    const v59 = makeObservedEntryFixture({
      minute: 180,
      protocolDocument: candidateJevProtocolV59Document,
    })
    const v59Built = buildObservedCandidateRequest(v59.owned.verified, OBSERVED_ON_FLAGS).built
    expect(v59Built.jevRequest.state.candidate).not.toHaveProperty('marketContext')

    const v60Off = makeObservedEntryFixture({
      minute: 180,
      protocolDocument: candidateJevProtocolV60Document,
    })
    const v60OffBuilt = buildObservedCandidateRequest(v60Off.owned.verified, OBSERVED_OFF_FLAGS).built
    expect(v60OffBuilt.jevRequest.state.candidate).not.toHaveProperty('marketContext')
  })

  test('withholds NTP-skewed Webull receipts without dropping valid V60 LONG or SHORT candidates', async () => {
    const webullTopic = 'dorvud.webull.raw.v1'
    const withSkewedWebull =
      (bar: {
        readonly symbol: string
        readonly open: string
        readonly high: string
        readonly low: string
        readonly close: string
        readonly volume: string
        readonly receivedAtMsOffset: number
        readonly availableAtMsOffset: number
        readonly receivedAtSubMs?: string
      }): NonNullable<ObservedEntryFixtureOptions['patchCut']> =>
      (cut, { query, endMs }) => {
        const receivedAtMs = endMs + bar.receivedAtMsOffset
        const receivedAt =
          bar.receivedAtSubMs === undefined
            ? new Date(receivedAtMs).toISOString()
            : new Date(receivedAtMs).toISOString().replace(/\.(\d{3})Z$/, `.$1${bar.receivedAtSubMs}Z`)
        const bytes = Buffer.from(
          JSON.stringify({
            result: [
              {
                symbol: bar.symbol,
                delay_minutes: '0',
                result: [
                  {
                    time: new Date(endMs - 60_000).toISOString().replace('Z', '+0000'),
                    trading_session: WebullSession.Regular,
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
        const rec = {
          topic: webullTopic,
          partition: 0,
          offset: '0',
          timestampMs: receivedAtMs,
          value: JSON.stringify({
            version: 1,
            provider: 'webull',
            feed: 'nasdaq_basic',
            captureId: '9e8cfeb4-538f-42bd-b2bf-000000000099',
            receivedAt,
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
        const source = cut.projection.sources.get(query.universeId)!
        const universe = { ...source, topics: { ...source.topics, webullBars: webullTopic } }
        const baseProjection = { ...cut.projection, webull: { ...cut.projection.webull, topic: webullTopic } }
        const projection = incorporateMarketRecord(baseProjection, rec, universe, endMs + bar.availableAtMsOffset)
        return attachStreamingTopicToCut(cut, webullTopic, projection)
      }

    // NTP-skewed LONG: availableAt (end+900) <= observedAt (end+1000) < receivedAt (end+1100)
    const longFixture = makeObservedEntryFixture({
      minute: 180,
      patchCut: withSkewedWebull({
        symbol: 'AMD',
        open: '100.00',
        high: '102.00',
        low: '99.50',
        close: '101.50',
        volume: '25000',
        receivedAtMsOffset: 1_100,
        availableAtMsOffset: 900,
      }),
    })
    const longWire = await admitObservedWire(longFixture)
    expect(longWire.target.selectedSymbols).toContain('AMD')
    const amdLong = longWire.prepared.plan.candidates.find((c) => c.symbol === 'AMD')!
    expect(amdLong.status).toBe(JevCandidatePlanStatus.Requested)
    if (amdLong.status === JevCandidatePlanStatus.Requested) {
      expect(amdLong.request.request.numericalState['webullContext']).toBeNull()
      const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(amdLong.request.request))
      expect(built.jevRequest.state.candidate.marketContext).toMatchObject({
        webullBarDirection: 'UNAVAILABLE',
        webullCloseVsIex: 'UNAVAILABLE',
        webullBarAgreement: 'UNAVAILABLE',
      })
    }

    // Sub-ms skewed SHORT: availableAt (end+1000) === observedAt (end+1000) < receivedAt (end+1000.000001)
    const shortFixture = makeObservedEntryFixture({
      minute: 180,
      closeAtMinute: (symbol, t) => {
        const frac = t <= 150 ? 0 : Math.min(1, (t - 150) / 30)
        return 100 * (1 + (-DEFAULT_OBSERVED_RET_FOR(symbol) * frac) / 10_000)
      },
      patchCut: withSkewedWebull({
        symbol: 'AMD',
        open: '100.00',
        high: '100.10',
        low: '98.50',
        close: '98.80',
        volume: '25000',
        receivedAtMsOffset: 1_000,
        availableAtMsOffset: 1_000,
        receivedAtSubMs: '000001',
      }),
    })
    const shortWire = await admitObservedWire(shortFixture)
    expect(shortWire.target.selectedSymbols).toContain('AMD')
    const amdShort = shortWire.prepared.plan.candidates.find((c) => c.symbol === 'AMD')!
    expect(amdShort.status).toBe(JevCandidatePlanStatus.Requested)
    if (amdShort.status === JevCandidatePlanStatus.Requested) {
      expect(amdShort.request.request.numericalState['webullContext']).toBeNull()
      const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(amdShort.request.request))
      expect(built.jevRequest.state.candidate.marketContext).toMatchObject({
        webullBarDirection: 'UNAVAILABLE',
        webullCloseVsIex: 'UNAVAILABLE',
        webullBarAgreement: 'UNAVAILABLE',
      })
    }
  })

  test('fails split-mismatched Webull bars closed to UNAVAILABLE on V60 wire and rejects forged claims', async () => {
    // Adverse LONG: 1:2 reverse split (Webull 200.10 vs IEX ~100.95) would previously emit FAVORABLE_DIVERGENCE.
    const longSplit = makeObservedEntryFixture({
      minute: 180,
      closeAtMinute: (symbol, t) => {
        if (symbol === 'SPY') {
          const frac = t <= 175 ? 0 : Math.min(1, (t - 175) / 5)
          return 100 * (1 + (20 * frac) / 10_000)
        }
        const frac = t <= 150 ? 0 : Math.min(1, (t - 150) / 30)
        return 100 * (1 + (DEFAULT_OBSERVED_RET_FOR(symbol) * frac) / 10_000)
      },
      patchCut: withObservedWebullBar({
        symbol: 'AMD',
        open: '200.00',
        high: '200.20',
        low: '199.80',
        close: '200.10',
        volume: '25000',
      }),
    })
    const longWire = await admitObservedWire(longSplit)
    expect(longWire.target.selectedSymbols).toContain('AMD')
    const amdLong = longWire.prepared.plan.candidates.find((c) => c.symbol === 'AMD')!
    if (amdLong.status !== JevCandidatePlanStatus.Requested) throw new Error('Expected AMD LONG request')
    const longBuilt = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(amdLong.request.request))
    expect(lintV59XenonJevRequest(longBuilt.jevRequest)).toEqual([])
    expect(longBuilt.jevRequest.state.candidate.marketContext).toEqual({
      webullBarDirection: 'UNAVAILABLE',
      webullCloseVsIex: 'UNAVAILABLE',
      webullBarAgreement: 'UNAVAILABLE',
      benchmarkRegime: 'STRONG_TAILWIND',
    })

    // Detached tampered V60 input claiming FAVORABLE_DIVERGENCE on the split-mismatched Webull bar fails closed.
    const forged = structuredClone(amdLong.request.request)
    const forgedXc = forged.numericalState['xenonCandidate'] as {
      featureInputs: { marketContext: XenonMarketContext }
    }
    forgedXc.featureInputs.marketContext = {
      webullBarDirection: 'FAVORABLE',
      webullCloseVsIex: 'FAVORABLE_DIVERGENCE',
      webullBarAgreement: 'AGREES',
      benchmarkRegime: 'STRONG_TAILWIND',
    }
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(forged))).toBe(true)
    expect(Result.isFailure(prepareEntryInferenceInput(forged))).toBe(true)

    // Adverse SHORT: 2:1 forward split (Webull 50.05 vs IEX ~99.05) would previously emit FAVORABLE_DIVERGENCE.
    const shortSplit = makeObservedEntryFixture({
      minute: 180,
      closeAtMinute: (symbol, t) => {
        if (symbol === 'SPY') {
          const frac = t <= 175 ? 0 : Math.min(1, (t - 175) / 5)
          return 100 * (1 + (-20 * frac) / 10_000)
        }
        const frac = t <= 150 ? 0 : Math.min(1, (t - 150) / 30)
        return 100 * (1 + (-DEFAULT_OBSERVED_RET_FOR(symbol) * frac) / 10_000)
      },
      patchCut: withObservedWebullBar({
        symbol: 'AMD',
        open: '50.00',
        high: '50.10',
        low: '49.90',
        close: '50.05',
        volume: '25000',
      }),
    })
    const shortWire = await admitObservedWire(shortSplit)
    expect(shortWire.target.selectedSymbols).toContain('AMD')
    const amdShort = shortWire.prepared.plan.candidates.find((c) => c.symbol === 'AMD')!
    if (amdShort.status !== JevCandidatePlanStatus.Requested) throw new Error('Expected AMD SHORT request')
    const shortBuilt = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(amdShort.request.request))
    expect(lintV59XenonJevRequest(shortBuilt.jevRequest)).toEqual([])
    expect(shortBuilt.jevRequest.state.candidate.marketContext).toEqual({
      webullBarDirection: 'UNAVAILABLE',
      webullCloseVsIex: 'UNAVAILABLE',
      webullBarAgreement: 'UNAVAILABLE',
      benchmarkRegime: 'STRONG_TAILWIND',
    })
  })
})
