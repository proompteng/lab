import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { candidateJevProtocolV59Document, candidateJevProtocolV60Document, v60EquityPolicyHash } from './protocol'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { buildV59XenonJevRequest, lintV59XenonJevRequest, v59XenonJevPolicyHash } from './v59-xenon-jev-questions'
import { buildV59XenonJevRequestCompact } from './v59-xenon-prompt'
import {
  buildObservedCandidateRequest,
  makeObservedEntryFixture,
  makeXenonFeatureInputs,
  sampleXenonChart,
} from './xenon-observed.test-support'
import { OBSERVED_OFF_FLAGS, OBSERVED_ON_FLAGS } from './xenon-risk.test-support'
import {
  TAPE_CONTEXT_MAX_BYTES,
  TapeContextSchema,
  tapeContextForCandidate,
  type XenonTapeContext,
} from './xenon-tape-context'

const BASE_OBSERVED_AT = '2026-09-04T16:31:01.000Z'
const BASE_WINDOW_END_AT = '2026-09-04T16:31:00.000Z'
const BASE_WINDOW_START_AT = '2026-09-04T16:01:00.000Z'
const BASE_LAST_BAR_AT = '2026-09-04T16:30:00.000Z'

const makeBaseInput = () => ({
  symbol: 'AMD',
  observedAt: BASE_OBSERVED_AT,
  windowEndAt: BASE_WINDOW_END_AT,
  lastBarEventAt: BASE_LAST_BAR_AT,
  lastClose: 103,
  maximumQuoteAgeMs: 10_000,
  session: {
    observedAt: BASE_OBSERVED_AT,
    completedBarWindowEndsAt: BASE_WINDOW_END_AT,
  },
  candidate: {
    symbol: 'AMD',
    priceWindow: {
      contextStartAt: BASE_WINDOW_START_AT,
      contextEndAt: BASE_WINDOW_END_AT,
      observedBarCount: 30,
      expectedBarCount: 30,
      missingMinuteAt: [] as string[],
      rangeLow: 100,
      rangeHigh: 104,
      totalVolume: 60_000,
    },
    returnsBps: { '1': 10, '5': 25, '15': 40, '30': 80 } as Record<string, number | null>,
    minuteLogReturnVolatilityBps: 8 as number | null,
    recent15mVolumeToPrior15m: 1.5 as number | null,
    quote: {
      bid: 102.98,
      ask: 103.02,
      bidSize: 600,
      askSize: 400,
      ageMs: 500,
    } as Record<string, unknown> | null,
    latestTrade: {
      price: 103.02,
      size: 100,
      ageMs: 400,
    } as Record<string, unknown> | null,
  },
})

const UNAVAILABLE_ALL: XenonTapeContext = {
  thirtyToFifteenMinutePath: 'UNAVAILABLE',
  fiveToOneMinutePath: 'UNAVAILABLE',
  latestOneMinuteMoveVsVolatility: 'UNAVAILABLE',
  recentWindowRangeLocation: 'UNAVAILABLE',
  fifteenMinuteVsPriorShareVolume: 'UNAVAILABLE',
  latestPrintVsQuote: 'UNAVAILABLE',
}

describe('xenon tapeContext', () => {
  test('classifies exact-window follow-through and reversal without treating nulls as zero', () => {
    const cases: readonly [number | null, number | null, XenonTapeContext['thirtyToFifteenMinutePath']][] = [
      [80, 40, 'UP_FOLLOW_THROUGH'],
      [-80, -40, 'DOWN_FOLLOW_THROUGH'],
      [20, -10, 'UP_REVERSED_DOWN'],
      [-20, 10, 'DOWN_REVERSED_UP'],
      [25, 25, 'FLAT_TO_UP'],
      [-25, -25, 'FLAT_TO_DOWN'],
      [20, 0, 'UP_STALLED'],
      [-20, 0, 'DOWN_STALLED'],
      [0, 15, 'DOWN_REVERSED_UP'],
      [0, -15, 'UP_REVERSED_DOWN'],
      [0, 0, 'FLAT'],
      [null, 15, 'UNAVAILABLE'],
      [15, null, 'UNAVAILABLE'],
      [-10_000, 0, 'UNAVAILABLE'],
      [Number.NaN, 10, 'UNAVAILABLE'],
    ]
    for (const [outer, inner, expected] of cases) {
      const input = makeBaseInput()
      input.candidate.returnsBps = { '1': 5, '5': 10, '15': inner, '30': outer }
      const result = tapeContextForCandidate(input)
      expect(result.thirtyToFifteenMinutePath).toBe(expected)
    }

    const partial = makeBaseInput()
    partial.candidate.returnsBps = { '1': -5, '5': 10, '15': 20, '30': null }
    expect(tapeContextForCandidate(partial)).toMatchObject({
      thirtyToFifteenMinutePath: 'UNAVAILABLE',
      fiveToOneMinutePath: 'UP_REVERSED_DOWN',
    })

    const flatToUp = makeBaseInput()
    flatToUp.candidate.returnsBps = { '1': 12, '5': 12, '15': 12, '30': 12 }
    expect(tapeContextForCandidate(flatToUp)).toMatchObject({
      thirtyToFifteenMinutePath: 'FLAT_TO_UP',
      fiveToOneMinutePath: 'FLAT_TO_UP',
    })
  })

  test('requires true missing minutes and exact endpoints, not just matching counts', () => {
    for (const missingMinuteAt of [
      ['2026-09-04T16:10:00.000Z', '2026-09-04T16:10:00.000Z'],
      ['2026-09-04T16:11:00.000Z', '2026-09-04T16:10:00.000Z'],
      ['2026-09-04T16:00:00.000Z'],
      ['2026-09-04T16:10:00.000000001Z'],
      [BASE_LAST_BAR_AT],
      [BASE_WINDOW_END_AT],
    ]) {
      const input = makeBaseInput()
      input.candidate.priceWindow.observedBarCount -= missingMinuteAt.length
      input.candidate.priceWindow.missingMinuteAt = missingMinuteAt
      expect(tapeContextForCandidate(input)).toEqual({ ...UNAVAILABLE_ALL, latestPrintVsQuote: 'AT_ASK' })
    }
    const shifted = makeBaseInput()
    shifted.candidate.priceWindow.contextStartAt = '2026-09-04T16:00:00.000Z'
    expect(tapeContextForCandidate(shifted)).toEqual({ ...UNAVAILABLE_ALL, latestPrintVsQuote: 'AT_ASK' })

    const opening = makeBaseInput()
    opening.candidate.priceWindow.contextStartAt = '2026-09-04T16:29:00.000Z'
    opening.candidate.priceWindow.expectedBarCount = 2
    opening.candidate.priceWindow.observedBarCount = 2
    expect(tapeContextForCandidate(opening)).toEqual({
      ...UNAVAILABLE_ALL,
      recentWindowRangeLocation: 'UPPER_THIRD',
      latestPrintVsQuote: 'AT_ASK',
    })

    const sparse = makeBaseInput()
    sparse.candidate.priceWindow.observedBarCount = 28
    sparse.candidate.priceWindow.missingMinuteAt = [BASE_WINDOW_START_AT, '2026-09-04T16:26:00.000Z']
    expect(tapeContextForCandidate(sparse)).toMatchObject({
      thirtyToFifteenMinutePath: 'UNAVAILABLE',
      fiveToOneMinutePath: 'UNAVAILABLE',
      recentWindowRangeLocation: 'UPPER_THIRD',
      fifteenMinuteVsPriorShareVolume: 'UNAVAILABLE',
    })
  })

  test('classifies latest move vs volatility and rejects degenerate or missing bars', () => {
    const cases: readonly [
      number | null,
      number | null,
      number,
      XenonTapeContext['latestOneMinuteMoveVsVolatility'],
    ][] = [
      [0, 0, 30, 'FLAT'],
      [5, 8, 30, 'WITHIN_VOLATILITY'],
      [-8, 8, 30, 'WITHIN_VOLATILITY'],
      [9, 8, 30, 'ELEVATED_VS_VOLATILITY'],
      [-16, 8, 30, 'ELEVATED_VS_VOLATILITY'],
      [17, 8, 30, 'OUTSIZED_VS_VOLATILITY'],
      [-1, 0, 30, 'OUTSIZED_VS_VOLATILITY'],
      [null, 8, 30, 'UNAVAILABLE'],
      [5, null, 30, 'UNAVAILABLE'],
      [5, -1, 30, 'UNAVAILABLE'],
      [5, 8, 2, 'UNAVAILABLE'],
    ]
    for (const [r1, vol, count, expected] of cases) {
      const input = makeBaseInput()
      input.candidate.returnsBps['1'] = r1
      input.candidate.minuteLogReturnVolatilityBps = vol
      input.candidate.priceWindow.observedBarCount = count
      expect(tapeContextForCandidate(input).latestOneMinuteMoveVsVolatility).toBe(expected)
    }
  })

  test('classifies recent range location, window coverage validation, and share volume ratio strictly', () => {
    const rangeCases: readonly [number, number, number, XenonTapeContext['recentWindowRangeLocation']][] = [
      [100, 100, 103, 'AT_LOW'],
      [100.3, 100, 103, 'AT_LOW'],
      [100.99, 100, 103, 'LOWER_THIRD'],
      [101.05, 100, 103, 'LOWER_THIRD'],
      [101.06, 100, 103, 'MIDDLE'],
      [101.94, 100, 103, 'MIDDLE'],
      [102.01, 100, 103, 'UPPER_THIRD'],
      [102.7, 100, 103, 'AT_HIGH'],
      [103, 100, 103, 'AT_HIGH'],
      [100, 100, 100, 'FLAT_RANGE'],
      [99.99, 100, 103, 'UNAVAILABLE'],
      [103.01, 100, 103, 'UNAVAILABLE'],
      [101, 103, 100, 'UNAVAILABLE'],
      [0, 0, 10, 'UNAVAILABLE'],
    ]
    for (const [close, low, high, expected] of rangeCases) {
      const input = makeBaseInput()
      input.lastClose = close
      input.candidate.priceWindow.rangeLow = low
      input.candidate.priceWindow.rangeHigh = high
      expect(tapeContextForCandidate(input).recentWindowRangeLocation).toBe(expected)
    }

    // Sparse valid coverage still evaluates bar-window fields; corrupt counts/timestamps fail closed.
    const sparse = makeBaseInput()
    sparse.candidate.priceWindow.observedBarCount = 29
    sparse.candidate.priceWindow.missingMinuteAt = ['2026-09-04T16:10:00.000Z']
    expect(tapeContextForCandidate(sparse).recentWindowRangeLocation).toBe('UPPER_THIRD')
    expect(tapeContextForCandidate(sparse).fifteenMinuteVsPriorShareVolume).toBe('UNAVAILABLE')

    const inconsistent = makeBaseInput()
    inconsistent.candidate.priceWindow.observedBarCount = 28
    inconsistent.candidate.priceWindow.missingMinuteAt = ['2026-09-04T16:10:00.000Z']
    expect(tapeContextForCandidate(inconsistent).recentWindowRangeLocation).toBe('UNAVAILABLE')

    const badMissingTs = makeBaseInput()
    badMissingTs.candidate.priceWindow.observedBarCount = 29
    badMissingTs.candidate.priceWindow.missingMinuteAt = ['not-a-timestamp']
    expect(tapeContextForCandidate(badMissingTs).recentWindowRangeLocation).toBe('UNAVAILABLE')

    // Volume ratio uses shared dead-banded buckets and never defaults missing ratio to 1.0.
    const volCases: readonly [
      number | null,
      number,
      number,
      number,
      XenonTapeContext['fifteenMinuteVsPriorShareVolume'],
    ][] = [
      [0, 30, 30, 10_000, 'ZERO_VOLUME'],
      [0.49, 30, 30, 10_000, 'DRY'],
      [0.5, 30, 30, 10_000, 'LIGHT'],
      [0.84, 30, 30, 10_000, 'LIGHT'],
      [0.85, 30, 30, 10_000, 'NORMAL'],
      [1, 30, 30, 10_000, 'NORMAL'],
      [1.25, 30, 30, 10_000, 'NORMAL'],
      [1.5, 30, 30, 10_000, 'ELEVATED'],
      [2, 30, 30, 10_000, 'ELEVATED'],
      [2.01, 30, 30, 10_000, 'SURGE'],
      [null, 30, 30, 10_000, 'UNAVAILABLE'],
      [-0.1, 30, 30, 10_000, 'UNAVAILABLE'],
      [1.5, 29, 30, 10_000, 'UNAVAILABLE'],
      [1.5, 30, 29, 10_000, 'UNAVAILABLE'],
      [1.5, 30, 30, 0, 'UNAVAILABLE'],
    ]
    for (const [ratio, obs, exp, vol, expected] of volCases) {
      const input = makeBaseInput()
      input.candidate.recent15mVolumeToPrior15m = ratio
      input.candidate.priceWindow.observedBarCount = obs
      input.candidate.priceWindow.expectedBarCount = exp
      input.candidate.priceWindow.totalVolume = vol
      expect(tapeContextForCandidate(input).fifteenMinuteVsPriorShareVolume).toBe(expected)
    }
  })

  test('classifies latest print vs quote with strict staleness checks', () => {
    const printCases: readonly [number, number, number, number, number, XenonTapeContext['latestPrintVsQuote']][] = [
      [100, 100.02, 100.03, 10, 500, 'ABOVE_ASK'],
      [100, 100.02, 100.02, 10, 500, 'AT_ASK'],
      [100, 100.02, 100.01, 10, 500, 'INSIDE_SPREAD'],
      [100, 100.02, 100, 10, 500, 'AT_BID'],
      [100, 100, 100, 10, 500, 'AT_LOCKED_QUOTE'],
      [100, 100.02, 99.99, 10, 500, 'BELOW_BID'],
      [100, 100.02, 100.01, 0, 500, 'UNAVAILABLE'],
      [100, 100.02, 100.01, 10, -1, 'UNAVAILABLE'],
      [100, 100.02, 100.01, 10, 10_001, 'UNAVAILABLE'],
    ]
    for (const [bid, ask, price, size, ageMs, expected] of printCases) {
      const input = makeBaseInput()
      input.candidate.quote = { bid, ask, bidSize: 100, askSize: 100, ageMs }
      input.candidate.latestTrade = { price, size, ageMs }
      expect(tapeContextForCandidate(input).latestPrintVsQuote).toBe(expected)
    }

    const noTrade = makeBaseInput()
    noTrade.candidate.latestTrade = null
    expect(tapeContextForCandidate(noTrade).latestPrintVsQuote).toBe('UNAVAILABLE')

    const staleQuote = makeBaseInput()
    staleQuote.candidate.quote = { bid: 100, ask: 100.02, bidSize: 100, askSize: 100, ageMs: 10_001 }
    staleQuote.candidate.latestTrade = { price: 100.01, size: 10, ageMs: 100 }
    expect(tapeContextForCandidate(staleQuote)).toMatchObject({
      latestPrintVsQuote: 'UNAVAILABLE',
    })
  })

  test('enforces one causal clock including sub-millisecond boundaries', () => {
    // Bar/window clock mismatches invalidate bar fields while valid quote/trade still evaluate.
    const barMismatches = [
      (i: ReturnType<typeof makeBaseInput>) => {
        i.session.completedBarWindowEndsAt = '2026-09-04T16:30:00.000Z'
      },
      (i: ReturnType<typeof makeBaseInput>) => {
        i.candidate.priceWindow.contextEndAt = '2026-09-04T16:30:00.000Z'
      },
      (i: ReturnType<typeof makeBaseInput>) => {
        i.windowEndAt = '2026-09-04T16:32:00.000Z'
        i.session.completedBarWindowEndsAt = '2026-09-04T16:32:00.000Z'
        i.candidate.priceWindow.contextEndAt = '2026-09-04T16:32:00.000Z'
        i.lastBarEventAt = '2026-09-04T16:31:00.000Z'
      },
      (i: ReturnType<typeof makeBaseInput>) => {
        i.lastBarEventAt = '2026-09-04T16:29:00.000Z'
      },
      (i: ReturnType<typeof makeBaseInput>) => {
        i.lastBarEventAt = '2026-09-04T16:30:00.000001Z'
      },
    ]
    for (const mutate of barMismatches) {
      const input = makeBaseInput()
      mutate(input)
      expect(tapeContextForCandidate(input)).toEqual({
        thirtyToFifteenMinutePath: 'UNAVAILABLE',
        fiveToOneMinutePath: 'UNAVAILABLE',
        latestOneMinuteMoveVsVolatility: 'UNAVAILABLE',
        recentWindowRangeLocation: 'UNAVAILABLE',
        fifteenMinuteVsPriorShareVolume: 'UNAVAILABLE',
        latestPrintVsQuote: 'AT_ASK',
      })
    }

    // Wrong symbol or mismatched observedAt clock invalidates everything.
    const clockMismatches = [
      (i: ReturnType<typeof makeBaseInput>) => {
        i.candidate.symbol = 'QQQ'
      },
      (i: ReturnType<typeof makeBaseInput>) => {
        i.session.observedAt = '2026-09-04T16:31:02.000Z'
      },
    ]
    for (const mutate of clockMismatches) {
      const input = makeBaseInput()
      mutate(input)
      expect(tapeContextForCandidate(input)).toEqual(UNAVAILABLE_ALL)
    }
  })

  test('stays under byte budgets, passes jaggedness lint for all enum literals, and changes requestHash per field', () => {
    const worstCase: XenonTapeContext = {
      thirtyToFifteenMinutePath: 'DOWN_FOLLOW_THROUGH',
      fiveToOneMinutePath: 'DOWN_FOLLOW_THROUGH',
      latestOneMinuteMoveVsVolatility: 'ELEVATED_VS_VOLATILITY',
      recentWindowRangeLocation: 'LOWER_THIRD',
      fifteenMinuteVsPriorShareVolume: 'ZERO_VOLUME',
      latestPrintVsQuote: 'AT_LOCKED_QUOTE',
    }
    expect(Buffer.byteLength(JSON.stringify(worstCase), 'utf8')).toBeLessThan(TAPE_CONTEXT_MAX_BYTES)
    expect(TAPE_CONTEXT_MAX_BYTES).toBe(500)

    const features = makeXenonFeatureInputs({
      symbol: 'NVDA',
      rawSignalValue: 18,
      dvol10Usd: 250_000_000,
      tobUsd: 50_000,
      spreadBps: 1,
    })
    const baseline = Result.getOrThrow(
      buildV59XenonJevRequestCompact({
        features,
        pngBase64: sampleXenonChart.dataBase64,
        pngHash: sampleXenonChart.pngHash,
      }),
    )
    const baselineFull = Result.getOrThrow(
      buildV59XenonJevRequest({
        features,
        pngBase64: sampleXenonChart.dataBase64,
        pngHash: sampleXenonChart.pngHash,
      }),
    )
    expect(baseline.requestHash).toBe(baselineFull.requestHash)
    expect(baseline.request.state.candidate).not.toHaveProperty('tapeContext')

    const baseTape: XenonTapeContext = {
      thirtyToFifteenMinutePath: 'UP_FOLLOW_THROUGH',
      fiveToOneMinutePath: 'UP_FOLLOW_THROUGH',
      latestOneMinuteMoveVsVolatility: 'WITHIN_VOLATILITY',
      recentWindowRangeLocation: 'UPPER_THIRD',
      fifteenMinuteVsPriorShareVolume: 'ELEVATED',
      latestPrintVsQuote: 'AT_ASK',
    }
    const baseWithTape = Result.getOrThrow(
      buildV59XenonJevRequestCompact({
        features: { ...features, tapeContext: baseTape },
        pngBase64: sampleXenonChart.dataBase64,
        pngHash: sampleXenonChart.pngHash,
      }),
    )
    expect(baseWithTape.requestHash).not.toBe(baseline.requestHash)
    expect(baseWithTape.request.questions).toEqual(baseline.request.questions)
    expect(baseWithTape.request.assets).toEqual(baseline.request.assets)
    expect(Buffer.byteLength(JSON.stringify(baseWithTape.request.state), 'utf8')).toBeLessThan(4096)
    expect(lintV59XenonJevRequest(baseWithTape.request)).toEqual([])

    const mutations: readonly [keyof XenonTapeContext, string][] = [
      ['thirtyToFifteenMinutePath', 'DOWN_REVERSED_UP'],
      ['fiveToOneMinutePath', 'UP_REVERSED_DOWN'],
      ['latestOneMinuteMoveVsVolatility', 'OUTSIZED_VS_VOLATILITY'],
      ['recentWindowRangeLocation', 'LOWER_THIRD'],
      ['fifteenMinuteVsPriorShareVolume', 'SURGE'],
      ['latestPrintVsQuote', 'BELOW_BID'],
    ]
    for (const [key, value] of mutations) {
      const mutated = Result.getOrThrow(
        buildV59XenonJevRequestCompact({
          features: { ...features, tapeContext: { ...baseTape, [key]: value } as XenonTapeContext },
          pngBase64: sampleXenonChart.dataBase64,
          pngHash: sampleXenonChart.pngHash,
        }),
      )
      expect(mutated.requestHash).not.toBe(baseWithTape.requestHash)
      expect(lintV59XenonJevRequest(mutated.request)).toEqual([])
    }

    // Verify every literal in TapeContextSchema passes jaggedness lint.
    const fields = TapeContextSchema.fields
    const fieldKeys = Object.keys(fields) as (keyof typeof fields)[]
    for (const key of fieldKeys) {
      const literals = (fields[key].ast as unknown as { readonly types: readonly { readonly literal: string }[] }).types
      for (const entry of literals) {
        const candidate = { ...baseTape, [key]: entry.literal } as XenonTapeContext
        const built = Result.getOrThrow(
          buildV59XenonJevRequestCompact({
            features: { ...features, tapeContext: candidate },
            pngBase64: sampleXenonChart.dataBase64,
            pngHash: sampleXenonChart.pngHash,
          }),
        )
        expect(lintV59XenonJevRequest(built.request)).toEqual([])
      }
    }

    // Removing tapeContext restores exact baseline requestHash.
    const restored = Result.getOrThrow(
      buildV59XenonJevRequestCompact({
        features,
        pngBase64: sampleXenonChart.dataBase64,
        pngHash: sampleXenonChart.pngHash,
      }),
    )
    expect(restored.requestHash).toBe(baseline.requestHash)

    // Protocol & policy hashes stay pinned.
    expect(v59XenonJevPolicyHash).toBe('77966361055af0a1a3a24c7ae9d03dcb9d06cc3e491d2efde128e062e67cfda4')
    expect(typeof v60EquityPolicyHash).toBe('string')
  })

  test('wires tapeContext into observed V60 PAPER requests, rejects V59/non-P2_MID, and preserves V59 requests', () => {
    const v60Owned = makeObservedEntryFixture({ protocolDocument: candidateJevProtocolV60Document }).owned
    const { entryInput: amdOn, built: builtOn } = buildObservedCandidateRequest(v60Owned.verified, OBSERVED_ON_FLAGS)
    const onState = builtOn.jevRequest.state as { readonly candidate?: { readonly tapeContext?: XenonTapeContext } }
    expect(onState.candidate?.tapeContext).toEqual({
      thirtyToFifteenMinutePath: 'UP_FOLLOW_THROUGH',
      fiveToOneMinutePath: 'UP_FOLLOW_THROUGH',
      latestOneMinuteMoveVsVolatility: 'OUTSIZED_VS_VOLATILITY',
      recentWindowRangeLocation: 'AT_HIGH',
      fifteenMinuteVsPriorShareVolume: 'NORMAL',
      latestPrintVsQuote: 'INSIDE_SPREAD',
    })
    expect(Buffer.byteLength(JSON.stringify(onState.candidate?.tapeContext), 'utf8')).toBeLessThan(
      TAPE_CONTEXT_MAX_BYTES,
    )
    expect(Buffer.byteLength(JSON.stringify(builtOn.jevRequest.state), 'utf8')).toBeLessThan(4096)
    expect(lintV59XenonJevRequest(builtOn.jevRequest as never)).toEqual([])

    const { built: offBuilt } = buildObservedCandidateRequest(v60Owned.verified, OBSERVED_OFF_FLAGS)
    const offState = offBuilt.jevRequest.state as { readonly candidate?: { readonly tapeContext?: unknown } }
    expect(offState.candidate?.tapeContext).toBeUndefined()

    const tamperedTag = structuredClone(amdOn.input) as unknown as {
      numericalState: { xenonCandidate: { tag: string; featureInputs: { tag: string } } }
    }
    tamperedTag.numericalState.xenonCandidate.tag = 'F1_DIR_SEMI'
    tamperedTag.numericalState.xenonCandidate.featureInputs.tag = 'F1_DIR_SEMI'
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(tamperedTag as never))).toBe(true)

    const v59Owned = makeObservedEntryFixture({ protocolDocument: candidateJevProtocolV59Document }).owned
    const { built: v59Built } = buildObservedCandidateRequest(v59Owned.verified, OBSERVED_ON_FLAGS)
    const v59State = v59Built.jevRequest.state as { readonly candidate?: { readonly tapeContext?: unknown } }
    expect(v59State.candidate?.tapeContext).toBeUndefined()

    const tamperedV59 = structuredClone(amdOn.input) as { protocol: unknown }
    tamperedV59.protocol = v59Owned.verified.protocol
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(tamperedV59 as never))).toBe(true)
  })
})

describe('observedMarket and tapeContext semantic reconciliation', () => {
  test('emits one canonical quote balance and one bar-coverage field while failing closed on corrupt window coverage', () => {
    const retFor = (symbol: string) =>
      symbol === 'AMD' ? 95 : symbol === 'MSFT' ? 85 : symbol === 'QQQ' ? 35 : symbol === 'NVDA' ? 2 : 15
    const closeAtMinute = (symbol: string, t: number) => {
      const frac = t <= 150 ? 0 : Math.min(1, (t - 150) / 30)
      return 100 * (1 + (retFor(symbol) * frac) / 10_000)
    }
    const { owned } = makeObservedEntryFixture({
      protocolDocument: candidateJevProtocolV60Document,
      closeAtMinute,
      transformBar: (bar, t) => {
        const close = closeAtMinute(bar.symbol, t)
        const volume = t < 150 ? 3_000 : t < 165 ? 2_000 : t < 176 ? 2_500 : 1_200
        return {
          ...bar,
          open: close * 0.9999,
          high: close * 1.0005,
          low: close * 0.9995,
          close,
          volume,
          vwap: close,
        }
      },
      transformQuote: (quote, close) => ({
        ...quote,
        bidPrice: close - 0.01,
        askPrice: close + 0.01,
        bidSize: 300,
        askSize: 250,
      }),
    })
    const { built } = buildObservedCandidateRequest(owned.verified, OBSERVED_ON_FLAGS, 'AMD')
    const candidate = (
      built.jevRequest.state as {
        readonly candidate: {
          readonly observedMarket: Record<string, unknown>
          readonly tapeContext: Record<string, unknown>
        }
      }
    ).candidate

    // 1. Single canonical quote balance (no BALANCED vs BID_HEAVY contradiction).
    expect(candidate.observedMarket['quoteDepthBalance']).toBe('BALANCED')
    expect(candidate.tapeContext).not.toHaveProperty('quoteBalance')
    expect(candidate.tapeContext['latestPrintVsQuote']).toBe('INSIDE_SPREAD')

    // 2. Single canonical bar coverage.
    expect(candidate.observedMarket['minuteBars']).toBe('COMPLETE')
    expect(candidate.tapeContext).not.toHaveProperty('windowCoverage')

    // 3. Exact 27 observedMarket keys (closeVsBollingerMiddle removed) and 6 tapeContext keys.
    expect(Object.keys(candidate.observedMarket)).toHaveLength(27)
    expect(candidate.observedMarket).not.toHaveProperty('closeVsBollingerMiddle')
    expect(Object.keys(candidate.tapeContext).sort()).toEqual([
      'fifteenMinuteVsPriorShareVolume',
      'fiveToOneMinutePath',
      'latestOneMinuteMoveVsVolatility',
      'latestPrintVsQuote',
      'recentWindowRangeLocation',
      'thirtyToFifteenMinutePath',
    ])

    // 4. Aligned range-location scale: top of both ranges yields AT_HIGH in both objects.
    expect(candidate.observedMarket['sessionRangeLocation']).toBe('AT_HIGH')
    expect(candidate.tapeContext['recentWindowRangeLocation']).toBe('AT_HIGH')

    // 5. Explicit horizon & unit volume labels with dead-banded ratio scale.
    expect(candidate.observedMarket['fiveMinuteVsEarlierTodayShareVolume']).toBe('DRY')
    expect(candidate.observedMarket).not.toHaveProperty('recentVolumeVsPrior')
    expect(candidate.observedMarket).not.toHaveProperty('sessionRelativeVolume')
    expect(candidate.observedMarket['sessionVsHistoricalDollarVolume']).toBeDefined()
    expect(candidate.tapeContext['fifteenMinuteVsPriorShareVolume']).toBe('NORMAL')

    // Corrupt window coverage fails closed all bar-window tape fields while preserving fresh quote print.
    const corruptCount = makeBaseInput()
    corruptCount.candidate.priceWindow.observedBarCount = 28
    corruptCount.candidate.priceWindow.missingMinuteAt = ['2026-09-04T16:10:00.000Z']
    expect(tapeContextForCandidate(corruptCount)).toEqual({
      thirtyToFifteenMinutePath: 'UNAVAILABLE',
      fiveToOneMinutePath: 'UNAVAILABLE',
      latestOneMinuteMoveVsVolatility: 'UNAVAILABLE',
      recentWindowRangeLocation: 'UNAVAILABLE',
      fifteenMinuteVsPriorShareVolume: 'UNAVAILABLE',
      latestPrintVsQuote: 'AT_ASK',
    } as never)

    const corruptTimestamp = makeBaseInput()
    corruptTimestamp.candidate.priceWindow.observedBarCount = 29
    corruptTimestamp.candidate.priceWindow.missingMinuteAt = ['not-a-timestamp']
    expect(tapeContextForCandidate(corruptTimestamp)).toEqual({
      thirtyToFifteenMinutePath: 'UNAVAILABLE',
      fiveToOneMinutePath: 'UNAVAILABLE',
      latestOneMinuteMoveVsVolatility: 'UNAVAILABLE',
      recentWindowRangeLocation: 'UNAVAILABLE',
      fifteenMinuteVsPriorShareVolume: 'UNAVAILABLE',
      latestPrintVsQuote: 'AT_ASK',
    } as never)
  })

  test('aligns range-location and volume-ratio scales across horizons including dead band around one', () => {
    const atHighRecent = makeBaseInput()
    atHighRecent.lastClose = 103.8
    atHighRecent.candidate.priceWindow.rangeLow = 100
    atHighRecent.candidate.priceWindow.rangeHigh = 104
    expect(
      (tapeContextForCandidate(atHighRecent) as unknown as Record<string, unknown>)['recentWindowRangeLocation'],
    ).toBe('AT_HIGH')

    for (const [ratio, expected] of [
      [0, 'ZERO_VOLUME'],
      [0.49, 'DRY'],
      [0.5, 'LIGHT'],
      [0.84, 'LIGHT'],
      [0.85, 'NORMAL'],
      [0.95, 'NORMAL'],
      [1.0, 'NORMAL'],
      [1.05, 'NORMAL'],
      [1.25, 'NORMAL'],
      [1.26, 'ELEVATED'],
      [2.0, 'ELEVATED'],
      [2.01, 'SURGE'],
    ] as const) {
      const sample = makeBaseInput()
      sample.candidate.recent15mVolumeToPrior15m = ratio
      expect(
        (tapeContextForCandidate(sample) as unknown as Record<string, unknown>)['fifteenMinuteVsPriorShareVolume'],
      ).toBe(expected)
    }
  })
})
