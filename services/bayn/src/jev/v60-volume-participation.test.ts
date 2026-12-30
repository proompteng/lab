import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { canonicalHashV1Result } from '../hash'
import { featureBarContentHash } from '../market-data/features/contract'
import technicalFixture from '../market-data/features/fixtures/technical-indicators-v1.json'
import {
  decodeTechnicalMarketFeature,
  TechnicalReadiness,
  type TechnicalMarketFeature,
} from '../market-data/features/technical-contract'
import type { IntradayBar } from '../market-data/intraday/model'
import { JevCandidatePlanStatus } from './batch'
import { makeJevObservation, ownJevObservation } from './observation'
import { candidateJevProtocolV59Document, v59EquityPolicyHash, v60EquityPolicyHash } from './protocol'
import { v59XenonJevPolicyHash, v60XenonJevPolicyHash } from './v59-xenon-jev-questions'
import {
  reproduceJevRequestFromObservation,
  reproduceJevTradingSignalBatchEvidence,
  xenonV59RequestFromObservation,
} from './trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { lintV59XenonJevRequest } from './v59-xenon-prompt'
import {
  computeObservedMarketBarContext,
  observedMarketForCandidate,
  type ObservedMarket,
  type ObservedMarketBarContextInput,
  type ObservedMarketQuoteInput,
} from './xenon-observed-market'
import {
  buildObservedCandidateRequest,
  DEFAULT_ABLATION_TECHNICAL_VALUES,
  DEFAULT_OBSERVED_RET_FOR,
  makeObservedEntryFixture,
  prepareObservedBatchRequests,
  xenonTestSession,
} from './xenon-observed.test-support'
import { OBSERVED_OFF_FLAGS, OBSERVED_ON_FLAGS } from './xenon-risk.test-support'
import { captureObservedWire } from './xenon-wire.test-support'

const EARLY_CLOSE_CALENDAR = (() => {
  const date = xenonTestSession.sessionDate
  return Result.getOrThrow(
    normalizeMarketCalendarResult(
      [{ date, session_open: '0400', session_close: '2000', open: '09:30', close: '13:00' }],
      { start: date, end: date },
    ),
  )
})()

type TestMaterial =
  | typeof technicalFixture.material
  | TechnicalMarketFeature['material']
  | (Omit<typeof technicalFixture.material, 'inputs' | 'values'> & {
      readonly inputs: TechnicalMarketFeature['material']['inputs']
      readonly values: TechnicalMarketFeature['material']['values']
    })

const rehashFeature = (
  material: TestMaterial,
  computedAtMs: number = technicalFixture.computedAtMs,
): TechnicalMarketFeature =>
  Result.getOrThrow(
    decodeTechnicalMarketFeature({
      ...technicalFixture,
      computedAtMs,
      material,
      featureId: Result.getOrThrow(canonicalHashV1Result(material)),
    }),
  )

const barsFromMaterial = (
  material: TestMaterial,
  overrides?: Partial<IntradayBar>,
): IntradayBar[] =>
  material.inputs.map((input) => ({
    provider: 'alpaca',
    feed: 'iex',
    delayClass: 'real_time_exchange_only',
    marketSession: 'regular',
    universeId: material.universeId,
    universeSymbolHash: material.universeSymbolHash,
    symbol: material.symbol,
    channel: 'bars',
    final: true,
    schemaVersion: 1,
    eventAt: new Date(Number(BigInt(input.eventTimeNanos) / 1_000_000n)).toISOString(),
    ingestedAt: new Date(Number(BigInt(input.ingestionTimeNanos) / 1_000_000n)).toISOString(),
    sourceTopic: input.sourceTopic,
    sourcePartition: input.sourcePartition,
    sourceOffset: input.sourceOffset,
    open: 100,
    high: 101,
    low: 99,
    close: 100,
    volume: 100,
    vwap: 100,
    tradeCount: '1',
    ...overrides,
  }))

const makeSyntheticTechnicalBars = (
  startMs: number,
  minutes: readonly number[],
  symbol = technicalFixture.material.symbol,
): { readonly bars: IntradayBar[]; readonly inputs: TechnicalMarketFeature['material']['inputs'] } => {
  const bars: IntradayBar[] = minutes.map((m, idx) => {
    const eventAt = new Date(startMs + m * 60_000).toISOString()
    const ingestedAt = new Date(startMs + (m + 1) * 60_000 + 1_000).toISOString()
    return {
      provider: 'alpaca',
      feed: 'iex',
      delayClass: 'real_time_exchange_only',
      marketSession: 'regular',
      universeId: technicalFixture.material.universeId,
      universeSymbolHash: technicalFixture.material.universeSymbolHash,
      symbol,
      channel: 'bars',
      final: true,
      schemaVersion: 1,
      eventAt,
      ingestedAt,
      sourceTopic: technicalFixture.material.inputs[0]!.sourceTopic,
      sourcePartition: 0,
      sourceOffset: String(idx),
      open: 100,
      high: 101,
      low: 99,
      close: 100,
      volume: 100,
      vwap: 100,
      tradeCount: '1',
    }
  })
  const inputs = bars.map((bar) => ({
    eventTimeNanos: String(BigInt(Date.parse(bar.eventAt)) * 1_000_000n),
    ingestionTimeNanos: String(BigInt(Date.parse(bar.ingestedAt)) * 1_000_000n),
    sourceTopic: bar.sourceTopic,
    sourcePartition: bar.sourcePartition,
    sourceOffset: bar.sourceOffset,
    contentHash: Result.getOrThrow(featureBarContentHash(bar)),
  }))
  return { bars, inputs }
}

const withHistoryVolume = (
  fixture: ReturnType<typeof makeObservedEntryFixture>,
  volume: number,
) => {
  const xenonHistory = fixture.observation.payload.xenonHistory!.map((day) => ({
    ...day,
    symbols: Object.fromEntries(
      Object.entries(day.symbols).map(([symbol, stats]) => [symbol, { ...stats, volume }]),
    ),
  }))
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: fixture.observation.payload.cycleId,
      authorityGenerationHash: fixture.observation.payload.authorityGenerationHash,
      portfolio: fixture.portfolio,
      protocol: fixture.protocol,
      snapshot: fixture.snapshot,
      xenonHistory,
      ...(fixture.observation.payload.equityShortEligibility === undefined
        ? {}
        : { equityShortEligibility: fixture.observation.payload.equityShortEligibility }),
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(observation.payload))
  return { ...fixture, observation, owned }
}

const barContextToObserved = (
  barContext: ObservedMarketBarContextInput,
  overrides: {
    readonly side?: 'LONG' | 'SHORT'
    readonly quote?: ObservedMarketQuoteInput
    readonly hasMinuteGaps?: boolean
  } = {},
): ObservedMarket =>
  observedMarketForCandidate({
    technical: undefined,
    symbol: 'AMD',
    windowEndMs: xenonTestSession.openMs + 76 * 60_000,
    observedAtMs: xenonTestSession.openMs + 76 * 60_000 + 1_000,
    lastBarAtMs: xenonTestSession.openMs + 75 * 60_000,
    lastCloseMicros: 100_000_000n,
    hasMinuteGaps: overrides.hasMinuteGaps ?? false,
    ...(overrides.side === undefined ? {} : { side: overrides.side }),
    ...(overrides.quote === undefined ? {} : { quote: overrides.quote }),
    barContext,
  })

describe('V60 volume participation integrity', () => {
  test('missing prints on a sparse dead tape yield DRY instead of inflated ELEVATED/NORMAL volume', async () => {
    // 1. Direct bar-context proof at minute 180: 30 printed bars of $150k vs $39M/390 = $100k/min.
    //    True pace: 30 * $150k / 181 = $24,861.88/min (0.25x -> DRY), NOT $150k (1.50x -> ELEVATED).
    const sparse180 = new Map<number, { high: number; low: number; close: number; volume: number }>()
    for (let m = 0; m <= 180; m += 6) {
      sparse180.set(m, { high: 100.2, low: 99.8, close: 100, volume: 1_500 })
    }
    const ctx180 = computeObservedMarketBarContext({
      barsByMinute: sparse180,
      signalMinute: 180,
      lookbackStartMinute: 150,
      totalSessionMinutes: 390,
      dvol10Usd: 39_000_000,
    })
    expect(ctx180.sessionAvgDollarVolumePerMinute).toBeCloseTo((31 * 150_000) / 181, 4)
    expect(ctx180.historicalAvgDollarVolumePerMinute).toBeCloseTo(100_000, 4)
    expect(barContextToObserved(ctx180, { side: 'LONG', hasMinuteGaps: true }).sessionVsHistoricalDollarVolume).toBe(
      'DRY',
    )

    // 2. Recent 5m collapse with 4 missing-print minutes yields DRY instead of GAP.
    const collapsedRecent = new Map<number, { high: number; low: number; close: number; volume: number }>()
    for (let m = 0; m <= 70; m++) {
      collapsedRecent.set(m, { high: 100.2, low: 99.8, close: 100, volume: 1_000 })
    }
    collapsedRecent.set(75, { high: 100.2, low: 99.8, close: 100, volume: 500 })
    const collapsedCtx = computeObservedMarketBarContext({
      barsByMinute: collapsedRecent,
      signalMinute: 75,
      lookbackStartMinute: 45,
      totalSessionMinutes: 390,
      dvol10Usd: 39_000_000,
    })
    expect(collapsedCtx.recentVolumeStatus).toBe('READY')
    expect(collapsedCtx.recentFiveMinuteAvgVolume).toBeCloseTo(100, 6)
    expect(collapsedCtx.earlierTodayAvgVolume).toBeCloseTo(1_000, 6)
    expect(
      barContextToObserved(collapsedCtx, { side: 'LONG', hasMinuteGaps: true }).fiveMinuteVsEarlierTodayShareVolume,
    ).toBe('DRY')

    // 3. Sparse earlier morning (10 prints of 1,000 in 71m = 140.85/min) + active recent 5m (1,000/min) -> SURGE.
    const sparseMorning = new Map<number, { high: number; low: number; close: number; volume: number }>()
    for (let m = 0; m < 70; m += 7) {
      sparseMorning.set(m, { high: 100.2, low: 99.8, close: 100, volume: 1_000 })
    }
    for (let m = 71; m <= 75; m++) {
      sparseMorning.set(m, { high: 100.2, low: 99.8, close: 100, volume: 1_000 })
    }
    const morningCtx = computeObservedMarketBarContext({
      barsByMinute: sparseMorning,
      signalMinute: 75,
      lookbackStartMinute: 45,
      totalSessionMinutes: 390,
      dvol10Usd: 39_000_000,
    })
    expect(morningCtx.recentVolumeStatus).toBe('READY')
    expect(morningCtx.recentFiveMinuteAvgVolume).toBeCloseTo(1_000, 6)
    expect(morningCtx.earlierTodayAvgVolume).toBeCloseTo(10_000 / 71, 6)
    expect(
      barContextToObserved(morningCtx, { side: 'LONG', hasMinuteGaps: true }).fiveMinuteVsEarlierTodayShareVolume,
    ).toBe('SURGE')

    // 4. End-to-end wire proof at minute 75 (rolling lookback 45..75, sparse 0..44).
    const sent = await captureObservedWire({
      minute: 75,
      filterBars: (bar) => {
        if (bar.symbol !== 'AMD') return true
        const m = Math.round((Date.parse(bar.eventAt) - xenonTestSession.openMs) / 60_000)
        if (m < 45) return m % 5 === 0
        if (m === 45 || m === 75) return true
        return m % 2 === 0
      },
      transformBar: (bar, t) => {
        const ret = DEFAULT_OBSERVED_RET_FOR(bar.symbol)
        const frac = t <= 45 ? 0 : Math.min(1, (t - 45) / 30)
        const close = 100 * (1 + (ret * frac) / 10_000)
        return {
          ...bar,
          open: close * 0.9999,
          high: close * 1.0005,
          low: close * 0.9995,
          close,
          volume: bar.symbol === 'AMD' ? 350 : 2_000,
          vwap: close,
        }
      },
    })
    const amdWire = sent.get('AMD')!
    expect(lintV59XenonJevRequest(amdWire.request)).toEqual([])
    expect(amdWire.request.state.candidate.observedMarket?.minuteBars).toBe('GAPS')
    expect(amdWire.request.state.candidate.observedMarket?.sessionVsHistoricalDollarVolume).toBe('DRY')
  })

  test('early-close 210m half-day keeps 390m historical per-minute baseline and rejects invalid session clocks', async () => {
    // $39M full-day median -> $100k/min baseline.
    // On a 210m half-day, trading at $90k/min is 0.90x NORMAL (buggy /210 gave 0.485x DRY).
    const halfDayBars = new Map<number, { high: number; low: number; close: number; volume: number }>()
    for (let m = 0; m <= 150; m++) {
      halfDayBars.set(m, { high: 100.2, low: 99.8, close: 100, volume: 900 })
    }
    const ctx90 = computeObservedMarketBarContext({
      barsByMinute: halfDayBars,
      signalMinute: 150,
      lookbackStartMinute: 120,
      totalSessionMinutes: 210,
      dvol10Usd: 39_000_000,
    })
    expect(ctx90.historicalAvgDollarVolumePerMinute).toBeCloseTo(100_000, 4)
    expect(ctx90.sessionAvgDollarVolumePerMinute).toBeCloseTo(90_000, 4)
    expect(barContextToObserved(ctx90, { side: 'LONG' }).sessionVsHistoricalDollarVolume).toBe('NORMAL')

    // Invalid totalSessionMinutes > 390 or signalMinute >= totalSessionMinutes fail closed to UNAVAILABLE.
    const overLong = computeObservedMarketBarContext({
      barsByMinute: halfDayBars,
      signalMinute: 150,
      lookbackStartMinute: 120,
      totalSessionMinutes: 450,
      dvol10Usd: 39_000_000,
    })
    expect(overLong.sessionAvgDollarVolumePerMinute).toBeNull()
    expect(overLong.historicalAvgDollarVolumePerMinute).toBeNull()
    expect(barContextToObserved(overLong, { side: 'LONG' }).sessionVsHistoricalDollarVolume).toBe('UNAVAILABLE')

    const pastClose = computeObservedMarketBarContext({
      barsByMinute: halfDayBars,
      signalMinute: 150,
      lookbackStartMinute: 120,
      totalSessionMinutes: 150,
      dvol10Usd: 39_000_000,
    })
    expect(pastClose.sessionAvgDollarVolumePerMinute).toBeNull()
    expect(pastClose.historicalAvgDollarVolumePerMinute).toBeNull()
    expect(barContextToObserved(pastClose, { side: 'LONG' }).sessionVsHistoricalDollarVolume).toBe('UNAVAILABLE')

    // End-to-end 210m early-close wire and replay proof at minute 45 with $100k/min (NORMAL, not LIGHT).
    const fixture = makeObservedEntryFixture({
      minute: 45,
      calendar: EARLY_CLOSE_CALENDAR,
      transformBar: (bar, t) => {
        const ret = DEFAULT_OBSERVED_RET_FOR(bar.symbol)
        const frac = t <= 15 ? 0 : Math.min(1, (t - 15) / 30)
        const close = 100 * (1 + (ret * frac) / 10_000)
        return {
          ...bar,
          open: close * 0.9999,
          high: close * 1.0005,
          low: close * 0.9995,
          close,
          volume: 1_000,
          vwap: close,
        }
      },
    })
    // History close averages ~94.5 -> volume 412_698 yields dvol10Usd ~ $39.0M ($100k/min on 390m).
    const replayFixture = withHistoryVolume(fixture, 412_698)
    const { built, entryInput } = buildObservedCandidateRequest(replayFixture.owned.verified, OBSERVED_ON_FLAGS, 'AMD')
    expect(built.jevRequest.state.candidate.observedMarket?.sessionVsHistoricalDollarVolume).toBe('NORMAL')
    expect(lintV59XenonJevRequest(built.jevRequest)).toEqual([])
    const batch = prepareObservedBatchRequests(replayFixture, { featureFlags: OBSERVED_ON_FLAGS })
    const amd = batch.plan.candidates.find((c) => c.symbol === 'AMD')
    expect(amd?.status).toBe(JevCandidatePlanStatus.Requested)
    if (amd?.status === JevCandidatePlanStatus.Requested) {
      expect(
        Result.getOrThrow(
          reproduceJevRequestFromObservation(amd.request, replayFixture.observation.payload, {
            featureFlags: OBSERVED_ON_FLAGS,
          }),
        ).requestHash,
      ).toBe(amd.request.requestHash)
    }
    expect(
      batch.builtBySymbol.get('AMD')?.jevRequest.state.candidate.observedMarket?.sessionVsHistoricalDollarVolume,
    ).toBe('NORMAL')
    expect(entryInput.requestHash).toBeDefined()
  })

  test('opening warmup withholds sessionVsHistoricalDollarVolume for positive volume while keeping ZERO_VOLUME', async () => {
    const openBars = new Map<number, { high: number; low: number; close: number; volume: number }>()
    openBars.set(0, { high: 100.5, low: 99.5, close: 100, volume: 12_000 })
    openBars.set(1, { high: 100.6, low: 99.8, close: 100, volume: 12_000 })
    const openCtx = computeObservedMarketBarContext({
      barsByMinute: openBars,
      signalMinute: 1,
      lookbackStartMinute: 0,
      totalSessionMinutes: 390,
      dvol10Usd: 195_000_000, // $500k/min full-day avg; opening burst is $1.2M/min (2.4x full-day)
    })
    expect(openCtx.sessionAvgDollarVolumePerMinute).toBeNull()
    expect(
      observedMarketForCandidate({
        technical: undefined,
        symbol: 'AMD',
        windowEndMs: xenonTestSession.openMs + 2 * 60_000,
        observedAtMs: xenonTestSession.openMs + 2 * 60_000 + 1_000,
        lastBarAtMs: xenonTestSession.openMs + 60_000,
        lastCloseMicros: 100_000_000n,
        hasMinuteGaps: false,
        side: 'LONG',
        barContext: openCtx,
      }).sessionVsHistoricalDollarVolume,
    ).toBe('UNAVAILABLE')

    const zeroOpenBars = new Map<number, { high: number; low: number; close: number; volume: number }>()
    zeroOpenBars.set(0, { high: 100, low: 100, close: 100, volume: 0 })
    zeroOpenBars.set(1, { high: 100, low: 100, close: 100, volume: 0 })
    const zeroOpenCtx = computeObservedMarketBarContext({
      barsByMinute: zeroOpenBars,
      signalMinute: 1,
      lookbackStartMinute: 0,
      totalSessionMinutes: 390,
      dvol10Usd: 195_000_000,
    })
    expect(zeroOpenCtx.sessionAvgDollarVolumePerMinute).toBe(0)
    expect(barContextToObserved(zeroOpenCtx, { side: 'LONG' }).sessionVsHistoricalDollarVolume).toBe('ZERO_VOLUME')

    // End-to-end wire check at minute 1 (F1/F3_W1A opening entry).
    const sent = await captureObservedWire({ minute: 1 })
    const amd = sent.get('AMD')!
    expect(amd.request.state.candidate.observedMarket?.sessionVsHistoricalDollarVolume).toBe('UNAVAILABLE')
    expect(amd.request.state.candidate.observedMarket?.fiveMinuteVsEarlierTodayShareVolume).toBe('WARMING')
  })

  test('promotes elapsed-past-horizon WARMING to GAP on gapped technical features while preserving genuine warmup', async () => {
    const startMs = technicalFixture.material.windowStartMs
    const gap = { status: TechnicalReadiness.Gap, value: null } as const
    const warm = { status: TechnicalReadiness.Warming, value: null } as const

    // 1. Minute 61 (elapsed = 62 >= 61) with 2 missing bars (60 bars < 61): realizedVolatility WARMING -> GAP.
    const mins61 = Array.from({ length: 62 }, (_, i) => i).filter((m) => m !== 30 && m !== 31)
    const { bars: bars61, inputs: inputs61 } = makeSyntheticTechnicalBars(startMs, mins61)
    const end61 = startMs + 62 * 60_000
    const feat61 = rehashFeature(
      {
        ...technicalFixture.material,
        windowStartMs: startMs,
        windowEndMs: end61,
        inputs: inputs61,
        values: {
          ...DEFAULT_ABLATION_TECHNICAL_VALUES,
          ema12PriceMicros: gap,
          ema26PriceMicros: gap,
          macdPriceMicros: gap,
          macdSignalPriceMicros: gap,
          macdHistogramPriceMicros: gap,
          rsi14Micros: gap,
          weightedCloseSessionPriceMicros: gap,
          vwapSessionPriceMicros: gap,
          realizedVolatility60ReturnsPpm: warm,
        },
      },
      end61 + 1_000,
    )
    const obs61 = observedMarketForCandidate({
      technical: feat61,
      symbol: feat61.material.symbol,
      sessionDate: feat61.material.sessionDate,
      windowStartMs: startMs,
      windowEndMs: end61,
      observedAt: new Date(end61 + 1_000).toISOString(),
      observedAtMs: end61 + 1_000,
      lastBarAtMs: end61 - 60_000,
      lastCloseMicros: 100_000_000n,
      hasMinuteGaps: true,
      bars: bars61,
      side: 'LONG',
    })
    expect(obs61.minuteBars).toBe('GAPS')
    expect(obs61.realizedVolatility).toBe('GAP')

    // 2. Minute 10 (elapsed = 11 >= 5) with 4 bars (< 5): vwap5m/weightedClose5m WARMING -> GAP.
    const mins10 = [0, 8, 9, 10]
    const { bars: bars10, inputs: inputs10 } = makeSyntheticTechnicalBars(startMs, mins10)
    const end10 = startMs + 11 * 60_000
    const feat10 = rehashFeature(
      {
        ...technicalFixture.material,
        windowStartMs: startMs,
        windowEndMs: end10,
        inputs: inputs10,
        values: {
          ema12PriceMicros: gap,
          ema26PriceMicros: gap,
          macdPriceMicros: gap,
          macdSignalPriceMicros: gap,
          macdHistogramPriceMicros: gap,
          rsi14Micros: gap,
          bollingerMiddlePriceMicros: warm,
          bollingerUpperPriceMicros: warm,
          bollingerLowerPriceMicros: warm,
          weightedClose5mPriceMicros: warm,
          weightedCloseSessionPriceMicros: gap,
          vwap5mPriceMicros: warm,
          vwapSessionPriceMicros: gap,
          realizedVolatility60ReturnsPpm: warm,
        },
      },
      end10 + 1_000,
    )
    const obs10 = observedMarketForCandidate({
      technical: feat10,
      symbol: feat10.material.symbol,
      sessionDate: feat10.material.sessionDate,
      windowStartMs: startMs,
      windowEndMs: end10,
      observedAt: new Date(end10 + 1_000).toISOString(),
      observedAtMs: end10 + 1_000,
      lastBarAtMs: end10 - 60_000,
      lastCloseMicros: 100_000_000n,
      hasMinuteGaps: true,
      bars: bars10,
      side: 'LONG',
    })
    expect(obs10.closeVsFiveMinuteVwap).toBe('GAP')
    expect(obs10.closeVsFiveMinuteWeightedClose).toBe('GAP')
    // Elapsed 11 < 20 and < 61: still genuinely warming on Bollinger and realizedVolatility.
    expect(obs10.closeVsBollingerBands).toBe('WARMING')
    expect(obs10.bollingerBandwidth).toBe('WARMING')
    expect(obs10.realizedVolatility).toBe('WARMING')

    // 3. Minute 30 (elapsed = 31 >= 20) with 19 bars (< 20): bollinger* WARMING -> GAP.
    const mins30 = [0, ...Array.from({ length: 18 }, (_, i) => 13 + i)]
    const { bars: bars30, inputs: inputs30 } = makeSyntheticTechnicalBars(startMs, mins30)
    const end30 = startMs + 31 * 60_000
    const feat30 = rehashFeature(
      {
        ...technicalFixture.material,
        windowStartMs: startMs,
        windowEndMs: end30,
        inputs: inputs30,
        values: {
          ...DEFAULT_ABLATION_TECHNICAL_VALUES,
          ema12PriceMicros: gap,
          ema26PriceMicros: gap,
          macdPriceMicros: gap,
          macdSignalPriceMicros: gap,
          macdHistogramPriceMicros: gap,
          rsi14Micros: gap,
          bollingerMiddlePriceMicros: warm,
          bollingerUpperPriceMicros: warm,
          bollingerLowerPriceMicros: warm,
          weightedCloseSessionPriceMicros: gap,
          vwapSessionPriceMicros: gap,
          realizedVolatility60ReturnsPpm: warm,
        },
      },
      end30 + 1_000,
    )
    const obs30 = observedMarketForCandidate({
      technical: feat30,
      symbol: feat30.material.symbol,
      sessionDate: feat30.material.sessionDate,
      windowStartMs: startMs,
      windowEndMs: end30,
      observedAt: new Date(end30 + 1_000).toISOString(),
      observedAtMs: end30 + 1_000,
      lastBarAtMs: end30 - 60_000,
      lastCloseMicros: 100_000_000n,
      hasMinuteGaps: true,
      bars: bars30,
      side: 'LONG',
    })
    expect(obs30.closeVsBollingerBands).toBe('GAP')
    expect(obs30.bollingerBandwidth).toBe('GAP')
    expect(obs30.realizedVolatility).toBe('WARMING')

    // 4. End-to-end wire proof at minute 75 with missing bars leaving realizedVolatility WARMING -> GAP.
    const sent = await captureObservedWire({
      minute: 75,
      filterBars: (bar) => {
        if (bar.symbol !== 'AMD') return true
        const m = Math.round((Date.parse(bar.eventAt) - xenonTestSession.openMs) / 60_000)
        return m < 10 || m > 35
      },
      attachTechnicalSymbol: 'AMD',
      technicalValues: {
        ...DEFAULT_ABLATION_TECHNICAL_VALUES,
        ema12PriceMicros: gap,
        ema26PriceMicros: gap,
        macdPriceMicros: gap,
        macdSignalPriceMicros: gap,
        macdHistogramPriceMicros: gap,
        rsi14Micros: gap,
        weightedCloseSessionPriceMicros: gap,
        vwapSessionPriceMicros: gap,
        realizedVolatility60ReturnsPpm: warm,
      },
    })
    expect(sent.get('AMD')!.request.state.candidate.observedMarket?.realizedVolatility).toBe('GAP')

    // 5. Genuine early warmup at minute 1 (elapsed 2 < 5) retains WARMING.
    const openSent = await captureObservedWire({
      minute: 1,
      attachTechnicalSymbol: 'AMD',
      technicalValues: {
        ema12PriceMicros: warm,
        ema26PriceMicros: warm,
        macdPriceMicros: warm,
        macdSignalPriceMicros: warm,
        macdHistogramPriceMicros: warm,
        rsi14Micros: warm,
        bollingerMiddlePriceMicros: warm,
        bollingerUpperPriceMicros: warm,
        bollingerLowerPriceMicros: warm,
        weightedClose5mPriceMicros: warm,
        weightedCloseSessionPriceMicros: DEFAULT_ABLATION_TECHNICAL_VALUES.weightedCloseSessionPriceMicros,
        vwap5mPriceMicros: warm,
        vwapSessionPriceMicros: DEFAULT_ABLATION_TECHNICAL_VALUES.vwapSessionPriceMicros,
        realizedVolatility60ReturnsPpm: warm,
      },
    })
    expect(openSent.get('AMD')!.request.state.candidate.observedMarket).toMatchObject({
      closeVsFiveMinuteVwap: 'WARMING',
      closeVsBollingerBands: 'WARMING',
      realizedVolatility: 'WARMING',
    })
  })

  test('fails closed on corrupt volume, missing endBar, omitted side, and zero indicator prices', () => {
    // Corrupt negative / NaN volume -> UNAVAILABLE (not GAP).
    const corruptBars = new Map<number, { high: number; low: number; close: number; volume: number }>()
    for (let m = 0; m <= 10; m++) {
      corruptBars.set(m, { high: 100.2, low: 99.8, close: 100, volume: m === 3 ? -50 : 1_000 })
    }
    const corruptCtx = computeObservedMarketBarContext({
      barsByMinute: corruptBars,
      signalMinute: 10,
      lookbackStartMinute: 0,
      totalSessionMinutes: 390,
      dvol10Usd: 39_000_000,
    })
    expect(corruptCtx.recentVolumeStatus).toBe('UNAVAILABLE')
    expect(corruptCtx.sessionRangeStatus).toBe('UNAVAILABLE')
    expect(corruptCtx.sessionAvgDollarVolumePerMinute).toBeNull()
    expect(barContextToObserved(corruptCtx, { side: 'LONG' })).toMatchObject({
      fiveMinuteVsEarlierTodayShareVolume: 'UNAVAILABLE',
      sessionRangeLocation: 'UNAVAILABLE',
      sessionVsHistoricalDollarVolume: 'UNAVAILABLE',
    })

    const nanBars = new Map(corruptBars)
    nanBars.set(3, { high: 100.2, low: 99.8, close: 100, volume: Number.NaN })
    const nanCtx = computeObservedMarketBarContext({
      barsByMinute: nanBars,
      signalMinute: 10,
      lookbackStartMinute: 0,
      totalSessionMinutes: 390,
      dvol10Usd: 39_000_000,
    })
    expect(nanCtx.recentVolumeStatus).toBe('UNAVAILABLE')
    expect(nanCtx.sessionRangeStatus).toBe('UNAVAILABLE')

    // Missing endBar -> GAP on recent volume and session range, null/UNAVAILABLE on session dollar volume.
    const missingEnd = new Map<number, { high: number; low: number; close: number; volume: number }>()
    for (let m = 0; m < 10; m++) {
      missingEnd.set(m, { high: 100.2, low: 99.8, close: 100, volume: 1_000 })
    }
    const missingEndCtx = computeObservedMarketBarContext({
      barsByMinute: missingEnd,
      signalMinute: 10,
      lookbackStartMinute: 0,
      totalSessionMinutes: 390,
      dvol10Usd: 39_000_000,
    })
    expect(missingEndCtx.recentVolumeStatus).toBe('GAP')
    expect(missingEndCtx.sessionRangeStatus).toBe('GAP')
    expect(missingEndCtx.sessionAvgDollarVolumePerMinute).toBeNull()

    // Omitted side yields executionSideDepth UNAVAILABLE instead of silently reading askNotional.
    const quote: ObservedMarketQuoteInput = {
      symbol: 'AMD',
      bidPrice: 99.99,
      askPrice: 100.01,
      bidSize: 500,
      askSize: 700,
      ageMs: 250,
      maximumQuoteAgeMs: 10_000,
    }
    expect(barContextToObserved(missingEndCtx, { quote })).toMatchObject({
      executionSideDepth: 'UNAVAILABLE',
      quoteDepthBalance: 'ASK_LEAN',
    })

    // Zero price on ema12 / vwap5m / bollingerMiddle yields UNAVAILABLE on pair comparisons and bands.
    const zeroTechnical = rehashFeature({
      ...technicalFixture.material,
      values: {
        ...DEFAULT_ABLATION_TECHNICAL_VALUES,
        ema12PriceMicros: { status: TechnicalReadiness.Ready, value: '0' },
        vwap5mPriceMicros: { status: TechnicalReadiness.Ready, value: '0' },
        bollingerLowerPriceMicros: { status: TechnicalReadiness.Ready, value: '0' },
        bollingerMiddlePriceMicros: { status: TechnicalReadiness.Ready, value: '0' },
        bollingerUpperPriceMicros: { status: TechnicalReadiness.Ready, value: '0' },
      },
    })
    const zeroObs = observedMarketForCandidate({
      technical: zeroTechnical,
      symbol: zeroTechnical.material.symbol,
      sessionDate: zeroTechnical.material.sessionDate,
      windowStartMs: zeroTechnical.material.windowStartMs,
      windowEndMs: zeroTechnical.material.windowEndMs,
      observedAtMs: zeroTechnical.computedAtMs,
      lastBarAtMs: zeroTechnical.material.windowEndMs - 60_000,
      lastCloseMicros: 100_000_000n,
      hasMinuteGaps: false,
      bars: barsFromMaterial(zeroTechnical.material),
      side: 'LONG',
    })
    expect(zeroObs.fastVsSlowEma).toBe('UNAVAILABLE')
    expect(zeroObs.fiveMinuteVsSessionVwap).toBe('UNAVAILABLE')
    expect(zeroObs.closeVsBollingerBands).toBe('UNAVAILABLE')
    expect(zeroObs.bollingerBandwidth).toBe('UNAVAILABLE')
  })

  test('V60 jevBarSignalFor excludes premarket, future, post-cutoff, and non-final bars from priceWindow and volume stats', () => {
    const fixture = makeObservedEntryFixture({ minute: 75 })
    const { verified } = fixture.owned
    const { context, built: cleanBuilt } = buildObservedCandidateRequest(verified, OBSERVED_ON_FLAGS, 'AMD')
    const cleanEntry = Result.getOrThrow(xenonV59RequestFromObservation(verified, context))

    const sampleBar = verified.snapshot.bars.find((b) => b.symbol === 'AMD')!
    const contaminatedBars = [
      ...verified.snapshot.bars,
      // Premarket bar with massive volume.
      {
        ...sampleBar,
        eventAt: xenonTestSession.at(-5),
        ingestedAt: xenonTestSession.at(-4),
        marketSession: 'pre' as const,
        volume: 9_999_999,
        sourceOffset: '90001',
      },
      // Post-cutoff ingested bar inside the window.
      {
        ...sampleBar,
        eventAt: xenonTestSession.at(65),
        ingestedAt: verified.observedAt.replace('Z', '000001Z'),
        volume: 8_888_888,
        sourceOffset: '90002',
      },
      // Non-final bar inside the window.
      {
        ...sampleBar,
        eventAt: xenonTestSession.at(66),
        ingestedAt: xenonTestSession.at(67),
        final: false,
        volume: 7_777_777,
        sourceOffset: '90003',
      },
      // Future bar after rangeEndAt.
      {
        ...sampleBar,
        eventAt: xenonTestSession.at(76),
        ingestedAt: xenonTestSession.at(76, 500),
        volume: 6_666_666,
        sourceOffset: '90004',
      },
    ]
    const contaminatedSnapshot = { ...verified.snapshot, bars: contaminatedBars }
    const contaminatedEntry = Result.getOrThrow(
      xenonV59RequestFromObservation({ ...verified, snapshot: contaminatedSnapshot }, context),
    )
    const contaminatedBuilt = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(contaminatedEntry.input))

    expect(contaminatedEntry.input.numericalState['candidate']).toEqual(
      cleanEntry.input.numericalState['candidate'],
    )
    expect(contaminatedBuilt.jevRequest.state.candidate).toEqual(cleanBuilt.jevRequest.state.candidate)
    expect(contaminatedBuilt.jevRequestHash).toBe(cleanBuilt.jevRequestHash)
  })

  test('unaffected positive/negative controls, 10:1 split invariance, quote share units, and pinned protocol hashes', async () => {
    // 1. Positive control: sustained 2.2x dollar volume and 1.6x recent 5m surge.
    const posFixture = makeObservedEntryFixture({
      minute: 75,
      attachTechnicalSymbol: 'AMD',
      transformBar: (bar, t) => {
        const ret = DEFAULT_OBSERVED_RET_FOR(bar.symbol)
        const frac = t <= 45 ? 0 : Math.min(1, (t - 45) / 30)
        const close = 100 * (1 + (ret * frac) / 10_000)
        const volume = t >= 71 ? 800 : 500
        return { ...bar, open: close * 0.9999, high: close * 1.0005, low: close * 0.9995, close, volume, vwap: close }
      },
    })
    // history volume 99_470 @ ~94.5 -> dvol10Usd ~$9.40M -> $24,102/min. 532 avg vol * 100 = $53.2k/min (2.21x SURGE).
    const posObs = withHistoryVolume(posFixture, 99_470)
    const posBatch = prepareObservedBatchRequests(posObs, { featureFlags: OBSERVED_ON_FLAGS })
    const posBuilt = posBatch.builtBySymbol.get('AMD')!
    expect(lintV59XenonJevRequest(posBuilt.jevRequest)).toEqual([])
    expect(posBuilt.jevRequest.state.candidate.observedMarket).toMatchObject({
      minuteBars: 'COMPLETE',
      technicalAvailability: 'COMPLETE',
      sessionVsHistoricalDollarVolume: 'SURGE',
      fiveMinuteVsEarlierTodayShareVolume: 'ELEVATED',
    })
    expect(
      Result.getOrThrow(
        reproduceJevTradingSignalBatchEvidence(posObs.observation.payload, posBatch.plan, {
          featureFlags: OBSERVED_ON_FLAGS,
        }),
      ).plan.batchId,
    ).toBe(posBatch.plan.batchId)

    // 2. Negative control: identical price trajectory, weak volume (0.35x historical, 0.40x recent 5m).
    const negFixture = makeObservedEntryFixture({
      minute: 75,
      attachTechnicalSymbol: 'AMD',
      transformBar: (bar, t) => {
        const ret = DEFAULT_OBSERVED_RET_FOR(bar.symbol)
        const frac = t <= 45 ? 0 : Math.min(1, (t - 45) / 30)
        const close = 100 * (1 + (ret * frac) / 10_000)
        const volume = t >= 71 ? 35 : 88
        return { ...bar, open: close * 0.9999, high: close * 1.0005, low: close * 0.9995, close, volume, vwap: close }
      },
    })
    const negObs = withHistoryVolume(negFixture, 99_470)
    const negBatch = prepareObservedBatchRequests(negObs, { featureFlags: OBSERVED_ON_FLAGS })
    const negBuilt = negBatch.builtBySymbol.get('AMD')!
    expect(negBuilt.jevRequest.state.candidate.observedMarket).toMatchObject({
      minuteBars: 'COMPLETE',
      sessionVsHistoricalDollarVolume: 'DRY',
      fiveMinuteVsEarlierTodayShareVolume: 'DRY',
    })
    expect(negBuilt.jevRequestHash).not.toBe(posBuilt.jevRequestHash)
    expect(negBuilt.jevRequest.questions).toEqual(posBuilt.jevRequest.questions)
    // Changing bar volumes updates the volume histogram PNG; changing only historical dvol10Usd preserves the PNG.
    const negLowDvolObs = withHistoryVolume(negFixture, 15_000)
    const negLowDvolBuilt = buildObservedCandidateRequest(negLowDvolObs.owned.verified, OBSERVED_ON_FLAGS, 'AMD').built
    expect(negLowDvolBuilt.jevRequest.state.candidate.observedMarket?.sessionVsHistoricalDollarVolume).toBe('SURGE')
    expect(negLowDvolBuilt.jevRequestHash).not.toBe(negBuilt.jevRequestHash)
    expect(negLowDvolBuilt.jevRequest.questions).toEqual(negBuilt.jevRequest.questions)
    expect(negLowDvolBuilt.jevRequest.assets).toEqual(negBuilt.jevRequest.assets)

    // 3. 10:1 overnight split invariance: price 0.1x, share volume 10x -> identical dollar & relative volume.
    const splitFixture = makeObservedEntryFixture({
      minute: 75,
      transformBar: (bar, t) => {
        const ret = DEFAULT_OBSERVED_RET_FOR(bar.symbol)
        const frac = t <= 45 ? 0 : Math.min(1, (t - 45) / 30)
        const close = 10 * (1 + (ret * frac) / 10_000)
        const volume = t >= 71 ? 8_000 : 5_000
        return { ...bar, open: close * 0.9999, high: close * 1.0005, low: close * 0.9995, close, volume, vwap: close }
      },
    })
    const splitObs = withHistoryVolume(splitFixture, 99_470)
    const splitBuilt = buildObservedCandidateRequest(splitObs.owned.verified, OBSERVED_ON_FLAGS, 'AMD').built
    expect(splitBuilt.jevRequest.state.candidate.observedMarket?.sessionVsHistoricalDollarVolume).toBe(
      posBuilt.jevRequest.state.candidate.observedMarket?.sessionVsHistoricalDollarVolume,
    )
    expect(splitBuilt.jevRequest.state.candidate.observedMarket?.fiveMinuteVsEarlierTodayShareVolume).toBe(
      posBuilt.jevRequest.state.candidate.observedMarket?.fiveMinuteVsEarlierTodayShareVolume,
    )

    // 4. Quote size units (post-2025-11-03 whole shares): LONG reads ask notional, SHORT reads bid notional.
    const quoteCases = [
      ['LONG', 100, 10, 'THIN'],
      ['LONG', 100, 100, 'LIGHT'],
      ['LONG', 100, 300, 'MODERATE'],
      ['LONG', 100, 1_000, 'DEEP'],
      ['LONG', 100, 3_000, 'VERY_DEEP'],
      ['SHORT', 20, 3_000, 'THIN'],
      ['SHORT', 1_000, 20, 'DEEP'],
    ] as const
    const dummyCtx = computeObservedMarketBarContext({
      barsByMinute: new Map([[0, { high: 100, low: 100, close: 100, volume: 100 }]]),
      signalMinute: 0,
      lookbackStartMinute: 0,
      totalSessionMinutes: 390,
      dvol10Usd: 10_000_000,
    })
    for (const [side, bidSize, askSize, expectedDepth] of quoteCases) {
      const obs = barContextToObserved(dummyCtx, {
        side,
        quote: {
          symbol: 'AMD',
          bidPrice: 100,
          askPrice: 100,
          bidSize,
          askSize,
          ageMs: 100,
          maximumQuoteAgeMs: 10_000,
        },
      })
      expect(obs.executionSideDepth, `${side}:${bidSize}:${askSize}`).toBe(expectedDepth)
    }

    // 5. Pinned protocol hashes remain unchanged and V59 replay stays byte-identical.
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')
    expect(v59EquityPolicyHash).toBe('4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89')
    expect(v59XenonJevPolicyHash).toBe('77966361055af0a1a3a24c7ae9d03dcb9d06cc3e491d2efde128e062e67cfda4')
    expect(v60XenonJevPolicyHash).toMatch(/^[0-9a-f]{64}$/)

    const v59Fixture = makeObservedEntryFixture({
      minute: 75,
      protocolDocument: candidateJevProtocolV59Document,
    })
    const v59Off = prepareObservedBatchRequests(v59Fixture, { featureFlags: OBSERVED_OFF_FLAGS })
    const v59On = prepareObservedBatchRequests(v59Fixture, { featureFlags: OBSERVED_ON_FLAGS })
    expect(v59On.plan.batchId).toBe(v59Off.plan.batchId)
  })
})
