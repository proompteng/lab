import { expect, test } from 'bun:test'
import { Effect, Result } from 'effect'

import { canonicalHashV1Result, sha256 } from '../hash'
import {
  decodeChartSource,
  makeNativeChartEvidence,
  makeRetainedChartEvidenceV1,
  prewarmNativeChartEvidenceBatch,
  renderNativeCandlesPng,
} from './chart-evidence'

const source = {
  symbol: 'AAPL',
  windowEndAt: '2026-09-04T14:30:00.000Z',
  bars: [
    { minuteBeforeWindowEnd: 2, open: 100, high: 102, low: 99, close: 101, volume: 1000 },
    { minuteBeforeWindowEnd: 1, open: 101, high: 103, low: 100, close: 102, volume: 1200 },
  ],
}

test('repeated chart evidence retains the exact uncached renderer bytes', () => {
  const png = renderNativeCandlesPng(source.bars)
  const first = Result.getOrThrow(makeNativeChartEvidence(source))
  const repeated = Result.getOrThrow(makeNativeChartEvidence(structuredClone(source)))
  expect(first.pngHash).toBe(sha256(png))
  expect(first.image).toBe(`data:image/png;base64,${png.toString('base64')}`)
  expect(repeated).toEqual(first)
})

test('sparse fractional charts retain canonical v1 hashes and exact identified bars', () => {
  const input = {
    windowEndAt: '2026-09-04T14:30:00.000Z',
    symbol: 'ETH/USD',
    bars: [
      { volume: -0, close: 1.1e-7, low: 1e-7, high: 1.2e-7, open: 1e-7, minuteBeforeWindowEnd: 120 },
      { volume: 1e-8, close: 1.1e-7, low: 1e-7, high: 1.3e-7, open: 1.3e-7, minuteBeforeWindowEnd: 1 },
    ],
  }
  const decoded = Result.getOrThrow(decodeChartSource(input))
  const evidence = Result.getOrThrow(makeNativeChartEvidence(input))
  expect(evidence.barsHash).toBe(Result.getOrThrow(canonicalHashV1Result(decoded)))
  expect(evidence.bars).toStrictEqual([
    { ...input.bars[0], id: 'bar_2026-09-04T12:30:00.000Z', timestamp: '2026-09-04T12:30:00.000Z', chartLabel: '120' },
    { ...input.bars[1], id: 'bar_2026-09-04T14:29:00.000Z', timestamp: '2026-09-04T14:29:00.000Z', chartLabel: '1' },
  ])
  expect(Object.is(evidence.bars[0]?.volume, -0)).toBe(true)
})

test('chart validation reports schema errors before bar structure and minute alignment', () => {
  const bars = [{ minuteBeforeWindowEnd: 1, open: 1, close: 1, high: 1, low: 0, volume: 0 }]
  const input = { ...source, windowEndAt: '2026-09-04T14:30:01.000Z', bars }
  expect(makeNativeChartEvidence({ ...input, extra: true })).toMatchObject({
    _tag: 'Failure',
    failure: { message: 'Chart source requires identified completed OHLCV bars' },
  })
  expect(makeNativeChartEvidence(input)).toMatchObject({
    _tag: 'Failure',
    failure: { message: 'Chart source contains malformed, unordered or impossible completed bars' },
  })
  expect(makeNativeChartEvidence({ ...input, bars: source.bars })).toMatchObject({
    _tag: 'Failure',
    failure: { message: 'Chart source requires a completed minute boundary' },
  })
})

test('volume heights retain the same proportions for fractional asset units', () => {
  const fractional = source.bars.map((bar) => ({ ...bar, volume: bar.volume / 10_000_000 }))
  expect(renderNativeCandlesPng(fractional)).toEqual(renderNativeCandlesPng(source.bars))
})

test('retained fractional-volume images have a separate cache identity', () => {
  const fractional = { ...source, bars: source.bars.map((bar) => ({ ...bar, volume: bar.volume / 10_000_000 })) }
  const current = Result.getOrThrow(makeNativeChartEvidence(fractional))
  const retained = Result.getOrThrow(makeRetainedChartEvidenceV1(fractional))
  expect(current.barsHash).toBe(retained.barsHash)
  expect(current.pngHash).not.toBe(retained.pngHash)
  expect(Result.getOrThrow(makeNativeChartEvidence(fractional))).toEqual(current)
  expect(Result.getOrThrow(makeRetainedChartEvidenceV1(fractional))).toEqual(retained)
})

test('an all-zero volume window retains zero-height bars', () => {
  const empty = { ...source, bars: source.bars.map((bar) => ({ ...bar, volume: 0 })) }
  expect(Result.getOrThrow(makeNativeChartEvidence(empty)).image).toBe(
    Result.getOrThrow(makeRetainedChartEvidenceV1(empty)).image,
  )
})

test('caller changes to returned evidence cannot poison a later chart', () => {
  const first = Result.getOrThrow(makeNativeChartEvidence(source))
  const expected = structuredClone(first)
  Reflect.set(first, 'image', 'changed')
  Reflect.set(first, 'pngHash', 'changed')
  const bar = first.bars[0]
  if (bar === undefined) throw new Error('Missing source bar')
  Reflect.set(bar, 'high', 999)
  expect(Result.getOrThrow(makeNativeChartEvidence(source))).toEqual(expected)
})

test('every call validates and hashes the actual source before using rendered bytes', () => {
  const original = Result.getOrThrow(makeNativeChartEvidence(source))
  const changed = structuredClone(source)
  const bar = changed.bars[1]
  if (bar === undefined) throw new Error('Missing source bar')
  bar.close = 100
  const next = Result.getOrThrow(makeNativeChartEvidence(changed))
  expect(next.barsHash).not.toBe(original.barsHash)
  expect(next.pngHash).not.toBe(original.pngHash)
  expect(next.pngHash).toBe(sha256(renderNativeCandlesPng(changed.bars)))
  bar.low = 200
  expect(Result.isFailure(makeNativeChartEvidence(changed))).toBe(true)
  expect(Result.getOrThrow(makeNativeChartEvidence(source))).toEqual(original)
})

test('prewarmNativeChartEvidenceBatch matches sync PNG rendering byte-for-byte and skips malformed entries', async () => {
  const uniqueSources = Array.from({ length: 4 }, (_, index) => ({
    symbol: `SYM${index}`,
    windowEndAt: '2026-09-04T14:35:00.000Z',
    bars: [
      {
        minuteBeforeWindowEnd: 3,
        open: 100 + index,
        high: 102 + index,
        low: 99 + index,
        close: 101 + index,
        volume: 900 + index * 111,
      },
      {
        minuteBeforeWindowEnd: 2,
        open: 101 + index,
        high: 103 + index,
        low: 100 + index,
        close: 102 + index,
        volume: 1200 + index * 97,
      },
      {
        minuteBeforeWindowEnd: 1,
        open: 102 + index,
        high: 104 + index,
        low: 101 + index,
        close: 103 + index,
        volume: 1500 + index * 53,
      },
    ],
  }))
  const malformed = { symbol: 'BAD', windowEndAt: '2026-09-04T14:35:01.000Z', bars: [] }
  await Effect.runPromise(prewarmNativeChartEvidenceBatch([...uniqueSources, malformed, null]))
  for (const item of uniqueSources) {
    const png = renderNativeCandlesPng(item.bars)
    const evidence = Result.getOrThrow(makeNativeChartEvidence(item))
    expect(evidence.pngHash).toBe(sha256(png))
    expect(evidence.image).toBe(`data:image/png;base64,${png.toString('base64')}`)
  }
  expect(Result.isFailure(makeNativeChartEvidence(malformed))).toBe(true)
})
