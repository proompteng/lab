import { expect, test } from 'bun:test'
import { Result } from 'effect'

import {
  ANNOTATED_CHART_BIT_DEPTH,
  ANNOTATED_CHART_COLOR_TYPE,
  ANNOTATED_CHART_HEIGHT,
  ANNOTATED_CHART_PALETTE,
  ANNOTATED_CHART_WIDTH,
  PaletteIndex,
  computeAnnotatedChartProjection,
  computeCausalSessionVwap,
  computeCausalSessionVwapFromHistory,
  computeXenonBoundedExcursionPrice,
  inspectIndexedPng,
  renderXenonCandidateChart,
} from './annotated-chart-renderer'
import { renderNativeCandlesPng, type VisualBar } from './chart-evidence'

const makeIntradayBars = (count = 60, base = 105): VisualBar[] =>
  Array.from({ length: count }, (_, idx) => {
    const wave = Math.sin(idx * 0.28) * 0.85 + (idx - count / 2) * 0.02
    const open = Number((base + wave).toFixed(2))
    const delta = idx % 3 === 0 ? -0.22 : 0.26
    const close = Number((open + delta).toFixed(2))
    const high = Number((Math.max(open, close) + 0.18).toFixed(2))
    const low = Number((Math.min(open, close) - 0.19).toFixed(2))
    return {
      minuteBeforeWindowEnd: count - idx,
      open,
      high,
      low,
      close,
      volume: 12_000 + ((idx * 2_411) % 9_000),
    }
  })

test('auto-expands vertical y-axis so distant stop and excursion lines never clip outside the plot', () => {
  const bars = makeIntradayBars(30, 50)
  const projection = computeAnnotatedChartProjection(bars, {
    referencePrice: 50,
    direction: 'LONG',
    stopPrice: 44,
    stopBps: 1_200,
    lookbackStartIndex: 10,
    lookbackEndIndex: 20,
    favorableExcursionPrice: 58,
  })
  expect(projection.minPrice).toBeLessThan(44)
  expect(projection.maxPrice).toBeGreaterThan(58)
  expect(projection.stopPriceY).toBeGreaterThanOrEqual(projection.plot.top)
  expect(projection.stopPriceY).toBeLessThanOrEqual(projection.plot.bottom)
  expect(projection.targetPriceY).toBeGreaterThanOrEqual(projection.plot.top)
  expect(projection.targetPriceY).toBeLessThanOrEqual(projection.plot.bottom)
  expect(projection.targetPriceY!).toBeLessThan(projection.referencePriceY!)
  expect(projection.referencePriceY!).toBeLessThan(projection.stopPriceY!)
})

test('causal session VWAP prefix is invariant to appended future bars', () => {
  const bars = makeIntradayBars(40, 210)
  const prefix = bars.slice(0, 25)
  const vwapPrefix = computeCausalSessionVwap(prefix)
  const vwapFull = computeCausalSessionVwap(bars)
  expect(vwapFull.slice(0, 25)).toEqual([...vwapPrefix])
})

test('4-bit indexed Xenon PNG shrinks payload substantially vs legacy 32-bit RGBA chart-evidence PNG', () => {
  const bars = makeIntradayBars(60, 112)
  const latest = bars.at(-1)!
  const legacyPng = renderNativeCandlesPng(bars)
  const chart = Result.getOrThrow(
    renderXenonCandidateChart(bars, {
      referencePrice: latest.close,
      direction: 'LONG',
      stopPrice: latest.close * (1 - 150 / 10_000),
      stopBps: 150,
      lookbackStartIndex: 28,
      lookbackEndIndex: 59,
    }),
  )

  // Annotated 4-bit indexed PNG carries rich visual overlays while still cutting bytes by >= 40% vs blind RGBA-32
  expect(chart.png.byteLength).toBeLessThan(legacyPng.byteLength * 0.6)
  expect(chart.png.byteLength).toBeLessThan(4_000)
})

test('full-session VWAP history (>60 bars) shifts rendered VWAP series accurately and rejects invalid vwapSeries', () => {
  // 30 early heavy-volume bars around $90 followed by 60 visible bars around $102
  const earlySession = Array.from({ length: 30 }, (_, idx) => ({
    minuteBeforeWindowEnd: 90 - idx,
    open: 90,
    high: 90.4,
    low: 89.6,
    close: 90.1,
    volume: 120_000,
  }))
  const visible60 = makeIntradayBars(60, 102)
  const fullSession = [...earlySession, ...visible60]

  const trueSessionVwap = computeCausalSessionVwapFromHistory(fullSession, visible60.length)
  const truncatedWindowVwap = computeCausalSessionVwap(visible60)
  expect(trueSessionVwap.length).toBe(60)
  // Heavy early volume at $90 keeps true cumulative session VWAP well below the truncated 60-bar VWAP (~$102)
  expect(trueSessionVwap.at(-1)!).toBeLessThan(truncatedWindowVwap.at(-1)! - 4)

  const baseInput = {
    referencePrice: visible60.at(-1)!.close,
    direction: 'LONG' as const,
    stopPrice: visible60.at(-1)!.close * (1 - 150 / 10_000),
    stopBps: 150,
    lookbackStartIndex: 42,
    lookbackEndIndex: 59,
  }
  const withTrueSessionVwap = Result.getOrThrow(
    renderXenonCandidateChart(visible60, { ...baseInput, vwapSeries: trueSessionVwap }),
  )
  const withWindowOnlyVwap = Result.getOrThrow(renderXenonCandidateChart(visible60, baseInput))
  expect(withTrueSessionVwap.pngHash).not.toBe(withWindowOnlyVwap.pngHash)
  expect(withTrueSessionVwap.projection.minPrice).toBeLessThan(trueSessionVwap[0]!)

  // Non-positive or NaN vwapSeries entries fail closed
  const badSeries = [...trueSessionVwap]
  badSeries[10] = Number.NaN
  expect(Result.isFailure(renderXenonCandidateChart(visible60, { ...baseInput, vwapSeries: badSeries }))).toBe(true)
})

test('XENON_CANDIDATE renders deterministic 4-bit indexed LONG and SHORT overlays with all 6 visual channels', () => {
  const bars = makeIntradayBars(60, 110)
  const latest = bars.at(-1)!

  const input = {
    referencePrice: latest.close,
    direction: 'LONG' as const,
    stopPrice: latest.close * (1 - 150 / 10_000),
    stopBps: 150,
    lookbackStartIndex: 42,
    lookbackEndIndex: 59,
  }
  const longChart = Result.getOrThrow(renderXenonCandidateChart(bars, input))
  const longRepeated = Result.getOrThrow(renderXenonCandidateChart(bars, input))

  expect(longChart.pngHash).toBe(longRepeated.pngHash)
  expect(longChart.png.equals(longRepeated.png)).toBe(true)
  expect(longChart.width).toBe(ANNOTATED_CHART_WIDTH)
  expect(longChart.height).toBe(ANNOTATED_CHART_HEIGHT)
  expect(longChart.bitDepth).toBe(ANNOTATED_CHART_BIT_DEPTH)
  expect(longChart.colorType).toBe(ANNOTATED_CHART_COLOR_TYPE)
  expect(longChart.paletteSize).toBe(16)

  const longDecoded = Result.getOrThrow(inspectIndexedPng(longChart.png))
  expect(longDecoded.width).toBe(640)
  expect(longDecoded.height).toBe(384)
  expect(longDecoded.bitDepth).toBe(4)
  expect(longDecoded.colorType).toBe(3)
  expect(longDecoded.palette).toEqual(ANNOTATED_CHART_PALETTE.map((entry) => entry.rgb))
  expect(longDecoded.chunkTypes).toEqual(['IHDR', 'PLTE', 'IDAT', 'IEND'])
  // 4-bit indexed scanlines: (1 + 640/2) * 384 = 123,264 B vs 32-bit RGBA 983,424 B (8x reduction)
  expect(longDecoded.rawByteLength).toBe(321 * 384)
  expect(longDecoded.colorCounts[PaletteIndex.Bg] ?? 0).toBeGreaterThan(100_000)
  expect(longDecoded.colorCounts[PaletteIndex.Up] ?? 0).toBeGreaterThan(1_000)
  expect(longDecoded.colorCounts[PaletteIndex.Down] ?? 0).toBeGreaterThan(500)
  expect(longDecoded.colorCounts[PaletteIndex.RefBlue] ?? 0).toBeGreaterThan(400)
  expect(longDecoded.colorCounts[PaletteIndex.VwapAmber] ?? 0).toBeGreaterThan(400)
  expect(longDecoded.colorCounts[PaletteIndex.StopCrimson] ?? 0).toBeGreaterThan(400)
  expect(longDecoded.colorCounts[PaletteIndex.TargetEmerald] ?? 0).toBeGreaterThan(400)
  expect(longDecoded.colorCounts[PaletteIndex.StructFill] ?? 0).toBeGreaterThan(500)
  expect(longDecoded.colorCounts[PaletteIndex.StructEdge] ?? 0).toBeGreaterThan(200)
  expect(longDecoded.colorCounts[PaletteIndex.LongArrow] ?? 0).toBeGreaterThan(40)
  expect(longDecoded.colorCounts[PaletteIndex.ShortArrow] ?? 0).toBe(0)
  expect(longDecoded.colorCounts[PaletteIndex.PivotRing] ?? 0).toBe(0)

  const shortChart = Result.getOrThrow(
    renderXenonCandidateChart(bars, {
      referencePrice: latest.close,
      direction: 'SHORT',
      stopPrice: latest.close * (1 + 150 / 10_000),
      stopBps: 150,
      lookbackStartIndex: 42,
      lookbackEndIndex: 59,
    }),
  )
  const shortDecoded = Result.getOrThrow(inspectIndexedPng(shortChart.png))
  expect(shortDecoded.colorCounts[PaletteIndex.ShortArrow] ?? 0).toBeGreaterThan(40)
  expect(shortDecoded.colorCounts[PaletteIndex.LongArrow] ?? 0).toBe(0)
  expect(shortDecoded.colorCounts[PaletteIndex.PivotRing] ?? 0).toBe(0)
})

test('XENON_CANDIDATE separates the previous close and resets VWAP at the opening candle', () => {
  const bars = makeIntradayBars(32)
  const input = {
    referencePrice: bars.at(-1)!.close,
    direction: 'LONG' as const,
    stopPrice: 102,
    stopBps: 150,
    lookbackStartIndex: 30,
    lookbackEndIndex: 31,
  }
  const control = Result.getOrThrow(renderXenonCandidateChart(bars, input))
  const opening = Result.getOrThrow(renderXenonCandidateChart(bars, { ...input, sessionStartIndex: 30 }))
  const explicit = Result.getOrThrow(
    renderXenonCandidateChart(bars, {
      ...input,
      sessionStartIndex: 30,
      vwapSeries: [...Array<number>(30).fill(1000), ...computeCausalSessionVwap(bars.slice(30))],
    }),
  )
  const before = Result.getOrThrow(inspectIndexedPng(control.png)).colorCounts
  const after = Result.getOrThrow(inspectIndexedPng(opening.png)).colorCounts
  expect(after[PaletteIndex.Divider]!).toBeGreaterThan(before[PaletteIndex.Divider]! + 300)
  expect(after[PaletteIndex.VwapAmber]!).toBeGreaterThan(0)
  expect(after[PaletteIndex.VwapAmber]!).toBeLessThan(before[PaletteIndex.VwapAmber]!)
  expect(opening.pngHash).toBe(explicit.pngHash)
  for (const sessionStartIndex of [-1, 1.5, 31, 32]) {
    expect(Result.isFailure(renderXenonCandidateChart(bars, { ...input, sessionStartIndex }))).toBe(true)
  }
})

test('XENON_CANDIDATE uses bounded 1.0x stopBps excursion so candles are NOT compressed by 15% safety TP ceiling', () => {
  const bars = makeIntradayBars(60, 100)
  const latest = bars.at(-1)!
  const stopPrice = latest.close * (1 - 150 / 10_000)
  const expectedExcursion = computeXenonBoundedExcursionPrice(latest.close, 'LONG', 150, 1)
  expect(expectedExcursion).toBeCloseTo(latest.close * 1.015, 6)

  const xenonChart = Result.getOrThrow(
    renderXenonCandidateChart(bars, {
      referencePrice: latest.close,
      direction: 'LONG',
      stopPrice,
      stopBps: 150,
      lookbackStartIndex: 40,
      lookbackEndIndex: 59,
    }),
  )
  const candleSpanPx = (projection: typeof xenonChart.projection): number => {
    const minY = Math.min(...projection.bars.map((b) => b.highY))
    const maxY = Math.max(...projection.bars.map((b) => b.lowY))
    return maxY - minY
  }
  // Hypothetical chart polluted by the 15% (1,500 bp) safety TP ceiling collapses candle range
  const compressedProjection = computeAnnotatedChartProjection(bars, {
    referencePrice: latest.close,
    direction: 'LONG',
    stopPrice,
    stopBps: 150,
    lookbackStartIndex: 40,
    lookbackEndIndex: 59,
    favorableExcursionPrice: latest.close * 1.15,
  })
  const xenonSpan = candleSpanPx(xenonChart.projection)
  const compressedSpan = candleSpanPx(compressedProjection)
  expect(xenonSpan).toBeGreaterThanOrEqual(40)
  expect(xenonSpan).toBeGreaterThanOrEqual(compressedSpan * 4)

  // Explicit 15% safety TP ceiling fails closed
  expect(
    Result.isFailure(
      renderXenonCandidateChart(bars, {
        referencePrice: latest.close,
        direction: 'LONG',
        stopPrice,
        stopBps: 150,
        lookbackStartIndex: 40,
        lookbackEndIndex: 59,
        favorableExcursionPrice: latest.close * 1.15,
      }),
    ),
  ).toBe(true)
})

test('XENON_CANDIDATE fails closed on empty bars, inverted levels, bad indices, and out-of-range stopBps', () => {
  const bars = makeIntradayBars(30, 100)
  const latest = bars.at(-1)!

  expect(
    Result.isFailure(
      renderXenonCandidateChart([], {
        referencePrice: latest.close,
        direction: 'LONG',
        stopPrice: latest.close * 0.985,
        stopBps: 150,
        lookbackStartIndex: 0,
        lookbackEndIndex: 0,
      }),
    ),
  ).toBe(true)

  // Inverted LONG / SHORT stop
  expect(
    Result.isFailure(
      renderXenonCandidateChart(bars, {
        referencePrice: latest.close,
        direction: 'LONG',
        stopPrice: latest.close * 1.015,
        stopBps: 150,
        lookbackStartIndex: 10,
        lookbackEndIndex: 20,
      }),
    ),
  ).toBe(true)
  expect(
    Result.isFailure(
      renderXenonCandidateChart(bars, {
        referencePrice: latest.close,
        direction: 'SHORT',
        stopPrice: latest.close * 0.985,
        stopBps: 150,
        lookbackStartIndex: 10,
        lookbackEndIndex: 20,
      }),
    ),
  ).toBe(true)

  // Bad lookback indices and out-of-range stopBps
  expect(
    Result.isFailure(
      renderXenonCandidateChart(bars, {
        referencePrice: latest.close,
        direction: 'LONG',
        stopPrice: latest.close * 0.985,
        stopBps: 150,
        lookbackStartIndex: 20,
        lookbackEndIndex: 10,
      }),
    ),
  ).toBe(true)
  expect(
    Result.isFailure(
      renderXenonCandidateChart(bars, {
        referencePrice: latest.close,
        direction: 'LONG',
        stopPrice: latest.close * 0.999,
        stopBps: 10,
        lookbackStartIndex: 10,
        lookbackEndIndex: 20,
      }),
    ),
  ).toBe(true)
  expect(
    Result.isFailure(
      renderXenonCandidateChart(bars, {
        referencePrice: latest.close,
        direction: 'LONG',
        stopPrice: latest.close * 0.85,
        stopBps: 1500,
        lookbackStartIndex: 10,
        lookbackEndIndex: 20,
      }),
    ),
  ).toBe(true)
})
