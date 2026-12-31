import { expect, test } from 'bun:test'
import { inflateSync } from 'node:zlib'
import { Result } from 'effect'

import { regularEquitySessions } from '../market-hours'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import {
  ANNOTATED_CHART_BIT_DEPTH,
  ANNOTATED_CHART_COLOR_TYPE,
  ANNOTATED_CHART_HEIGHT,
  ANNOTATED_CHART_PALETTE,
  ANNOTATED_CHART_WIDTH,
  PaletteIndex,
  V60_FOCUSED_MIN_PRICE_SPAN_FRACTION,
  computeAnnotatedChartProjection,
  computeCausalSessionVwap,
  computeCausalSessionVwapFromHistory,
  computeXenonBoundedExcursionPrice,
  inspectIndexedPng,
  prewarmXenonCandidateChartBatch,
  renderXenonCandidateChart,
} from './annotated-chart-renderer'
import { renderNativeCandlesPng, type VisualBar } from './chart-evidence'
import { pinnedChartPngGolden } from './chart-runtime'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { JevPurpose } from './portfolio'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document } from './protocol'
import { reproduceJevRequestFromObservation, xenonV59RequestFromObservation } from './trading-signals'
import { makeJevEvaluationRequest } from './evidence'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { v59SessionFixture } from './v59-xenon-cutover.test-support'
import { lintV59XenonJevRequest } from './v59-xenon-prompt'
import { xenonEntryOrdersWithFeatures } from './xenon-signals'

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

const decodeIndexedPixels = (png: Buffer): Uint8Array => {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
  let offset = 8
  const idat: Uint8Array[] = []
  while (offset + 12 <= png.byteLength) {
    const length = view.getUint32(offset, false)
    const kind = Buffer.from(png.subarray(offset + 4, offset + 8)).toString('ascii')
    if (kind === 'IDAT') idat.push(png.subarray(offset + 8, offset + 8 + length))
    if (kind === 'IEND') break
    offset += 12 + length
  }
  const inflated = inflateSync(Buffer.concat(idat))
  const stride = 1 + ANNOTATED_CHART_WIDTH / 2
  const pixels = new Uint8Array(ANNOTATED_CHART_WIDTH * ANNOTATED_CHART_HEIGHT)
  for (let y = 0; y < ANNOTATED_CHART_HEIGHT; y++) {
    const row = y * stride
    for (let x = 0; x < ANNOTATED_CHART_WIDTH; x++) {
      const byte = inflated[row + 1 + (x >> 1)] ?? 0
      pixels[y * ANNOTATED_CHART_WIDTH + x] = (x & 1) === 0 ? (byte >> 4) & 0x0f : byte & 0x0f
    }
  }
  return pixels
}

const pixelAt = (pixels: Uint8Array, x: number, y: number): number => pixels[y * ANNOTATED_CHART_WIDTH + x] ?? -1

const countColorInRect = (
  pixels: Uint8Array,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  colors: readonly number[],
): number => {
  let count = 0
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      if (colors.includes(pixelAt(pixels, x, y))) count += 1
    }
  }
  return count
}

test('v60 geometry preserves real timestamps, interior gaps, trailing silence, and clock-positioned lookback band', () => {
  const minutes = [
    120, 119, 118, 117, 116, 115, 114, 113, 112, 111, 100, 99, 98, 97, 96, 70, 69, 68, 67, 66, 45, 44, 43, 42, 41, 15,
    14, 13, 12, 11,
  ]
  const bars: VisualBar[] = minutes.map((minuteBeforeWindowEnd, i) => {
    const open = 100 + i * 0.04
    const close = open + (i % 2 === 0 ? 0.12 : -0.06)
    return {
      minuteBeforeWindowEnd,
      open,
      high: Math.max(open, close) + 0.08,
      low: Math.min(open, close) - 0.08,
      close,
      volume: 10_000 + i * 250,
    }
  })
  const ref = bars.at(-1)!.close
  const chart = Result.getOrThrow(
    renderXenonCandidateChart(bars, {
      referencePrice: ref,
      direction: 'LONG',
      stopPrice: ref * (1 - 150 / 10_000),
      stopBps: 150,
      lookbackStartIndex: 25,
      lookbackEndIndex: 29,
      geometry: 'v60',
      windowMinutes: 120,
      lookbackStartMinuteBeforeWindowEnd: 31,
      lookbackEndMinuteBeforeWindowEnd: 1,
    }),
  )
  const pixels = decodeIndexedPixels(chart.png)
  const { plot, volumePlot, bodyWidth } = chart.projection
  const lastProj = chart.projection.bars.at(-1)!
  expect(bodyWidth).toBe(1)
  // Trailing 10-minute silence keeps last completed bar well left of right edge.
  expect(lastProj.x).toBeLessThan(plot.right - 20)
  // Zero candle, VWAP, or volume pixels in trailing silence after last bar.
  const trailingMarks = countColorInRect(pixels, lastProj.x + bodyWidth + 1, plot.top, plot.right, plot.bottom, [
    PaletteIndex.Up,
    PaletteIndex.Down,
    PaletteIndex.Ink,
    PaletteIndex.VwapAmber,
  ])
  const trailingVol = countColorInRect(
    pixels,
    lastProj.x + bodyWidth + 1,
    volumePlot.top,
    plot.right,
    volumePlot.bottom,
    [PaletteIndex.Up, PaletteIndex.Down, PaletteIndex.Ink],
  )
  expect(trailingMarks).toBe(0)
  expect(trailingVol).toBe(0)

  // Interior gap between minute 96 (idx 14) and minute 70 (idx 15) stays strictly empty.
  const gapLeft = chart.projection.bars[14]!.x + bodyWidth + 2
  const gapRight = chart.projection.bars[15]!.x - bodyWidth - 2
  expect(gapRight).toBeGreaterThan(gapLeft + 40)
  expect(
    countColorInRect(pixels, gapLeft, plot.top, gapRight, plot.bottom, [
      PaletteIndex.Up,
      PaletteIndex.Down,
      PaletteIndex.Ink,
      PaletteIndex.VwapAmber,
    ]),
  ).toBe(0)
  expect(
    countColorInRect(pixels, gapLeft, volumePlot.top, gapRight, volumePlot.bottom, [
      PaletteIndex.Up,
      PaletteIndex.Down,
      PaletteIndex.Ink,
    ]),
  ).toBe(0)

  // Clock-positioned lookback band spans to near right edge even though minute 1 has no bar.
  const rightEdgeStruct = countColorInRect(pixels, plot.right - 12, plot.top, plot.right, plot.bottom, [
    PaletteIndex.StructFill,
    PaletteIndex.StructEdge,
  ])
  expect(rightEdgeStruct).toBeGreaterThan(100)
})

test('v60 thin tape keeps narrow bodyWidth, neutral flat ticks, and no fake VWAP bridges across gaps', () => {
  const sparseMinutes = [110, 92, 71, 52, 35, 22, 10, 1]
  const bars: VisualBar[] = sparseMinutes.map((minuteBeforeWindowEnd, i) => ({
    minuteBeforeWindowEnd,
    open: 100 + i * 0.1,
    high: i % 2 === 0 ? 100 + i * 0.1 : 100 + i * 0.1 + 0.25,
    low: i % 2 === 0 ? 100 + i * 0.1 : 100 + i * 0.1 - 0.15,
    close: i % 2 === 0 ? 100 + i * 0.1 : 100 + i * 0.1 + 0.2,
    volume: 2_000,
  }))
  const ref = bars.at(-1)!.close
  const chart = Result.getOrThrow(
    renderXenonCandidateChart(bars, {
      referencePrice: ref,
      direction: 'LONG',
      stopPrice: ref * (1 - 150 / 10_000),
      stopBps: 150,
      lookbackStartIndex: 4,
      lookbackEndIndex: 7,
      geometry: 'v60',
      windowMinutes: 120,
      lookbackStartMinuteBeforeWindowEnd: 35,
      lookbackEndMinuteBeforeWindowEnd: 1,
    }),
  )
  const pixels = decodeIndexedPixels(chart.png)
  expect(chart.projection.bodyWidth).toBe(1)

  // Flat single-tick bar (idx 0) renders in neutral Ink, not Up green.
  const flatBar = chart.projection.bars[0]!
  expect(pixelAt(pixels, flatBar.x, flatBar.bodyTop)).toBe(PaletteIndex.Ink)
  expect(
    countColorInRect(pixels, flatBar.x - 1, chart.projection.plot.top, flatBar.x + 1, chart.projection.plot.bottom, [
      PaletteIndex.Up,
    ]),
  ).toBe(0)

  // Isolated bar still renders its amber VWAP tick at its own column, never bridging into the gap.
  const isolatedVwapAtBar = countColorInRect(
    pixels,
    flatBar.x - 1,
    chart.projection.plot.top,
    flatBar.x + 1,
    chart.projection.plot.bottom,
    [PaletteIndex.VwapAmber],
  )
  expect(isolatedVwapAtBar).toBeGreaterThan(0)
  for (let i = 1; i < chart.projection.bars.length; i++) {
    const left = chart.projection.bars[i - 1]!.x + chart.projection.bodyWidth + 1
    const right = chart.projection.bars[i]!.x - chart.projection.bodyWidth - 1
    expect(
      countColorInRect(pixels, left, chart.projection.plot.top, right, chart.projection.plot.bottom, [
        PaletteIndex.VwapAmber,
      ]),
    ).toBe(0)
  }
})

test('v60 dense 120m prevents distant VWAP stretch, auction spike volume crush, and right-badge collision', () => {
  const bars: VisualBar[] = Array.from({ length: 120 }, (_, i) => {
    const open = 100 + Math.sin(i * 0.2) * 0.35
    const close = open + (i % 2 === 0 ? 0.14 : -0.1)
    return {
      minuteBeforeWindowEnd: 120 - i,
      open,
      high: Math.max(open, close) + 0.08,
      low: Math.min(open, close) - 0.08,
      close,
      volume: i === 0 ? 500_000 : 10_000,
    }
  })
  const distantVwap = Array.from({ length: 120 }, () => 86)
  const ref = bars.at(-1)!.close
  const baseInput = {
    referencePrice: ref,
    direction: 'LONG' as const,
    stopPrice: ref * (1 - 150 / 10_000),
    stopBps: 150,
    lookbackStartIndex: 90,
    lookbackEndIndex: 119,
    vwapSeries: distantVwap,
  }
  const v59 = Result.getOrThrow(renderXenonCandidateChart(bars, baseInput))
  const v60 = Result.getOrThrow(
    renderXenonCandidateChart(bars, {
      ...baseInput,
      geometry: 'v60',
      windowMinutes: 120,
      lookbackStartMinuteBeforeWindowEnd: 30,
      lookbackEndMinuteBeforeWindowEnd: 1,
    }),
  )
  const candleSpan = (p: typeof v60.projection) =>
    Math.max(...p.bars.map((b) => b.lowY)) - Math.min(...p.bars.map((b) => b.highY))
  expect(candleSpan(v60.projection)).toBeGreaterThan(candleSpan(v59.projection) * 2)
  expect(v60.projection.minPrice).toBeGreaterThan(95)

  // Off-scale distant VWAP must NOT smear a horizontal amber line along PLOT.bottom.
  const pixels = decodeIndexedPixels(v60.png)
  expect(
    countColorInRect(
      pixels,
      v60.projection.plot.left,
      v60.projection.plot.bottom - 2,
      v60.projection.plot.right,
      v60.projection.plot.bottom,
      [PaletteIndex.VwapAmber],
    ),
  ).toBe(0)

  // Winsorized volume keeps normal 10k bars clearly visible (>= 20px) and caps the 500k spike with AccentDark.
  const normalBar = v60.projection.bars[10]!
  const normalVolHeight = countColorInRect(
    pixels,
    normalBar.x,
    v60.projection.volumePlot.top,
    normalBar.x,
    v60.projection.volumePlot.bottom,
    [PaletteIndex.Up, PaletteIndex.Down, PaletteIndex.Ink],
  )
  expect(normalVolHeight).toBeGreaterThanOrEqual(20)
  const spikeBar = v60.projection.bars[0]!
  expect(pixelAt(pixels, spikeBar.x, v60.projection.volumePlot.top)).toBe(PaletteIndex.AccentDark)

  // Rightmost candle & volume bar stay strictly inside plot bounds with clearance before RIGHT_BADGE_LEFT (608).
  const last = v60.projection.bars.at(-1)!
  expect(last.x + v60.projection.bodyWidth).toBeLessThanOrEqual(v60.projection.plot.right)
  expect(
    countColorInRect(
      pixels,
      v60.projection.plot.right + 1,
      v60.projection.plot.top,
      607,
      v60.projection.volumePlot.bottom,
      [PaletteIndex.Up, PaletteIndex.Down, PaletteIndex.Ink],
    ),
  ).toBe(0)
})

test('v60 opening chart keeps prior-day divider clean, clamps lookback band, and preserves right-edge margin', () => {
  const prior: VisualBar[] = Array.from({ length: 18 }, (_, i) => {
    const minutesBeforeClose = 30 - i - (i >= 10 ? 2 : 0)
    const minuteBeforeWindowEnd = 4 + minutesBeforeClose + 1
    return {
      minuteBeforeWindowEnd,
      open: 99 + i * 0.02,
      high: 99.2 + i * 0.02,
      low: 98.8 + i * 0.02,
      close: 99.05 + i * 0.02,
      volume: 8_000,
    }
  })
  const today: VisualBar[] = [
    { minuteBeforeWindowEnd: 4, open: 99.5, high: 99.9, low: 99.4, close: 99.8, volume: 22_000 },
    { minuteBeforeWindowEnd: 2, open: 99.8, high: 100.1, low: 99.7, close: 100.0, volume: 18_000 },
  ]
  const bars = [...prior, ...today]
  const sessionStartIndex = prior.length
  const chart = Result.getOrThrow(
    renderXenonCandidateChart(bars, {
      referencePrice: 100.0,
      direction: 'LONG',
      stopPrice: 98.5,
      stopBps: 150,
      sessionStartIndex,
      lookbackStartIndex: sessionStartIndex,
      lookbackEndIndex: bars.length - 1,
      geometry: 'v60',
      windowMinutes: 35,
      lookbackStartMinuteBeforeWindowEnd: 4,
      lookbackEndMinuteBeforeWindowEnd: 1,
    }),
  )
  const pixels = decodeIndexedPixels(chart.png)
  const dividerX = Math.round(
    (chart.projection.bars[sessionStartIndex - 1]!.x + chart.projection.bars[sessionStartIndex]!.x) / 2,
  )
  expect(pixelAt(pixels, dividerX, chart.projection.plot.top + 10)).toBe(PaletteIndex.Divider)
  // Lookback band and VWAP never bleed left of the prior-day divider.
  expect(
    countColorInRect(
      pixels,
      chart.projection.plot.left,
      chart.projection.plot.top,
      dividerX - 2,
      chart.projection.plot.bottom,
      [PaletteIndex.StructFill, PaletteIndex.StructEdge, PaletteIndex.VwapAmber],
    ),
  ).toBe(0)
  // Wide opening bars (bodyWidth === 5) never spill past PLOT.right.
  expect(chart.projection.bodyWidth).toBe(5)
  expect(chart.projection.bars.at(-1)!.x + chart.projection.bodyWidth).toBeLessThanOrEqual(chart.projection.plot.right)
  // Prior-day gap columns stay empty.
  const priorGapL = chart.projection.bars[9]!.x + chart.projection.bodyWidth + 1
  const priorGapR = chart.projection.bars[10]!.x - chart.projection.bodyWidth - 1
  expect(priorGapR).toBeGreaterThan(priorGapL)
  expect(
    countColorInRect(pixels, priorGapL, chart.projection.plot.top, priorGapR, chart.projection.plot.bottom, [
      PaletteIndex.Up,
      PaletteIndex.Down,
      PaletteIndex.Ink,
    ]),
  ).toBe(0)
})

test('v60 LONG and SHORT keep last completed bar unobstructed and marked with AccentDark divider tick', () => {
  const bars: VisualBar[] = Array.from({ length: 30 }, (_, i) => ({
    minuteBeforeWindowEnd: 30 - i,
    open: 100 + i * 0.03,
    high: 100.15 + i * 0.03,
    low: 99.85 + i * 0.03,
    close: i === 29 ? 100.9 : 100.05 + i * 0.03,
    volume: 10_000,
  }))
  for (const direction of ['LONG', 'SHORT'] as const) {
    const ref = bars.at(-1)!.close
    const stopPrice = direction === 'LONG' ? ref * 0.985 : ref * 1.015
    const chart = Result.getOrThrow(
      renderXenonCandidateChart(bars, {
        referencePrice: ref,
        direction,
        stopPrice,
        stopBps: 150,
        lookbackStartIndex: 0,
        lookbackEndIndex: 29,
        geometry: 'v60',
        windowMinutes: 30,
        lookbackStartMinuteBeforeWindowEnd: 30,
        lookbackEndMinuteBeforeWindowEnd: 1,
      }),
    )
    const info = Result.getOrThrow(inspectIndexedPng(chart.png))
    if (direction === 'LONG') {
      expect(chart.projection.targetPriceY!).toBeLessThan(chart.projection.referencePriceY!)
      expect(chart.projection.referencePriceY!).toBeLessThan(chart.projection.stopPriceY!)
      expect(info.colorCounts[PaletteIndex.LongArrow]!).toBeGreaterThan(40)
      expect(info.colorCounts[PaletteIndex.ShortArrow]!).toBe(0)
    } else {
      expect(chart.projection.stopPriceY!).toBeLessThan(chart.projection.referencePriceY!)
      expect(chart.projection.referencePriceY!).toBeLessThan(chart.projection.targetPriceY!)
      expect(info.colorCounts[PaletteIndex.ShortArrow]!).toBeGreaterThan(40)
      expect(info.colorCounts[PaletteIndex.LongArrow]!).toBe(0)
    }
    const pixels = decodeIndexedPixels(chart.png)
    const last = chart.projection.bars.at(-1)!
    const refY = chart.projection.referencePriceY!
    // Last completed bar body at referencePriceY is never overwritten by RefBlue dashed line.
    expect(pixelAt(pixels, last.x, refY)).not.toBe(PaletteIndex.RefBlue)
    // Pane divider carries the AccentDark alignment marker directly under the last bar.
    expect(pixelAt(pixels, last.x, 274)).toBe(PaletteIndex.AccentDark)
  }
})

test('v60 cache stays isolated from v59 pinned golden hash and rejects invalid v60 geometry bounds', () => {
  const baseInput = {
    direction: 'LONG' as const,
    referencePrice: 100,
    stopPrice: 98.5,
    stopBps: 150,
    lookbackStartIndex: 0,
    lookbackEndIndex: 29,
    sessionStartIndex: 0,
  }
  const v59Before = Result.getOrThrow(renderXenonCandidateChart(pinnedChartPngGolden.bars, baseInput))
  const v60 = Result.getOrThrow(
    renderXenonCandidateChart(pinnedChartPngGolden.bars, {
      ...baseInput,
      geometry: 'v60',
      windowMinutes: 30,
      lookbackStartMinuteBeforeWindowEnd: 30,
      lookbackEndMinuteBeforeWindowEnd: 1,
    }),
  )
  const v59After = Result.getOrThrow(renderXenonCandidateChart(pinnedChartPngGolden.bars, baseInput))
  expect(v60.pngHash).not.toBe(v59Before.pngHash)
  expect(v59After.pngHash).toBe(v59Before.pngHash)

  for (const bad of [
    { ...baseInput, geometry: 'v60' as const, windowMinutes: 20 },
    { ...baseInput, geometry: 'v60' as const, windowMinutes: 121 },
    { ...baseInput, geometry: 'v60' as const, lookbackStartMinuteBeforeWindowEnd: 30 },
    {
      ...baseInput,
      geometry: 'v60' as const,
      lookbackStartMinuteBeforeWindowEnd: 5,
      lookbackEndMinuteBeforeWindowEnd: 10,
    },
    {
      ...baseInput,
      geometry: 'v60' as const,
      sessionStartIndex: 10,
      lookbackStartIndex: 10,
      lookbackStartMinuteBeforeWindowEnd: 25,
      lookbackEndMinuteBeforeWindowEnd: 1,
    },
  ]) {
    expect(Result.isFailure(renderXenonCandidateChart(pinnedChartPngGolden.bars, bad))).toBe(true)
  }
})

test('upstream v60 flow preserves real timestamps on sparse IEX minute windows while v59 stays exact', () => {
  const { calendar, sessionDate } = streamingFixtureRequest()
  const session = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!
  const openMs = Date.parse(session.openAt)
  const signalMinute = 180
  const observedAt = new Date(openMs + (signalMinute + 1) * 60_000 + 1_000).toISOString()
  const expiresAt = new Date(Date.parse(observedAt) + candidateJevProtocolV60Document.inferenceValidityMs).toISOString()
  const makeFixture = (doc: typeof candidateJevProtocolV60Document | typeof candidateJevProtocolV59Document) => {
    const portfolio = xenonOpeningPortfolioAt(observedAt)
    const accountId = portfolio.brokerState.account.accountId
    const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, doc)
    const constant = (v: number) => Object.fromEntries(query.candidateSymbols.map((s) => [s, v]))
    const raw = makeIntradayMomentumTestSnapshot(protocol, query, constant(0.002), 100, constant(1_000))
    const keepMinutes = new Set<number>([0, 1, 29, 150, 151, 152, 165, 166, 167, 178, 179, 180])
    const bars = raw.bars
      .filter((bar) => {
        const m = (Date.parse(bar.eventAt) - openMs) / 60_000
        return keepMinutes.has(m)
      })
      .map((bar) => {
        const m = (Date.parse(bar.eventAt) - openMs) / 60_000
        const close = m <= 150 ? 100 : 100 + ((m - 150) / 30) * 1.2
        const open = close - 0.05
        return { ...bar, open, high: close + 0.05, low: open - 0.05, close, vwap: close, volume: 10_000 }
      })
    const { snapshot } = streamingFixtureFromRaw({ ...raw, bars }, query)
    const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
    const observation = Result.getOrThrow(
      makeJevObservation({
        cycleId: draft.identity.cycleId,
        authorityGenerationHash: 'b'.repeat(64),
        portfolio,
        protocol,
        snapshot,
        ...v59SessionFixture(query.candidateSymbols, accountId, observedAt, openMs, true, true),
      }),
    )
    const owned = Result.getOrThrow(ownJevObservation(observation.payload))
    const [ctx] = Result.getOrThrow(xenonEntryOrdersWithFeatures(owned.verified, { graceMinutes: 2 }))
    if (ctx === undefined) throw new Error('Expected at least one sparse Xenon leg')
    const prepared = Result.getOrThrow(xenonV59RequestFromObservation(owned.verified, ctx))
    const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(prepared.input))
    return { draft, observation, owned, ctx, prepared, built }
  }

  const v60 = makeFixture(candidateJevProtocolV60Document)
  const v59 = makeFixture(candidateJevProtocolV59Document)

  // V60 keeps ONLY bars inside [signalMinute-119, signalMinute] with real minuteBeforeWindowEnd offsets.
  const v60Offsets = v60.prepared.input.chartSource.bars.map((b) => b.minuteBeforeWindowEnd)
  expect(v60Offsets).toEqual([31, 30, 29, 16, 15, 14, 3, 2, 1])
  expect(v60.built.context.visibleSessionVwap).toHaveLength(v60Offsets.length)
  expect(lintV59XenonJevRequest(v60.built.jevRequest)).toEqual([])
  const evalReq = Result.getOrThrow(
    makeJevEvaluationRequest({
      schemaVersion: 'bayn.jev-evaluation-request.v3',
      cycleId: v60.draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      snapshotId: v60.owned.verified.snapshot.manifest.snapshotId,
      symbol: v60.ctx.order.symbol,
      requestHash: v60.prepared.requestHash,
      request: v60.prepared.input,
      observedAt,
      expiresAt,
    }),
  )
  expect(Result.isSuccess(reproduceJevRequestFromObservation(evalReq, v60.observation.payload))).toBe(true)

  // V59 retains legacy compressed offsets unchanged.
  expect(v59.prepared.input.chartSource.bars.map((b) => b.minuteBeforeWindowEnd)).toEqual([
    12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1,
  ])
  expect(v59.built.jevRequestHash).not.toBe(v60.built.jevRequestHash)
})

const measureColoredPriceOccupancy = (
  pixels: Uint8Array,
  plot: { readonly left: number; readonly right: number; readonly top: number; readonly bottom: number },
): { readonly occupancyPx: number; readonly medianColumnHeightPx: number } => {
  let minY = plot.bottom + 1
  let maxY = plot.top - 1
  const columnHeights: number[] = []
  for (let x = plot.left; x <= plot.right; x++) {
    let colMin = plot.bottom + 1
    let colMax = plot.top - 1
    for (let y = plot.top; y <= plot.bottom; y++) {
      const color = pixelAt(pixels, x, y)
      if (color === PaletteIndex.Up || color === PaletteIndex.Down) {
        if (y < minY) minY = y
        if (y > maxY) maxY = y
        if (y < colMin) colMin = y
        if (y > colMax) colMax = y
      }
    }
    if (colMax >= colMin) columnHeights.push(colMax - colMin + 1)
  }
  columnHeights.sort((a, b) => a - b)
  return {
    occupancyPx: maxY >= minY ? maxY - minY + 1 : 0,
    medianColumnHeightPx: columnHeights.length === 0 ? 0 : columnHeights[Math.floor(columnHeights.length / 2)]!,
  }
}

const makeExactRangeBars = (
  count: number,
  base: number,
  rangeBps: number,
  direction: 'LONG' | 'SHORT',
): VisualBar[] => {
  const totalSpan = (base * rangeBps) / 10_000
  const half = totalSpan / 2
  const raw = Array.from({ length: count }, (_, i) => {
    const t = count <= 1 ? 1 : i / (count - 1)
    const drift = (direction === 'LONG' ? 1 : -1) * (t - 0.5) * totalSpan * 0.55
    const wave = Math.sin(i * 0.45) * half * 0.35 + Math.cos(i * 0.19) * half * 0.15
    const open = base + drift + wave
    const step = ((i % 3 === 0 ? -1 : 1) * (direction === 'LONG' ? 1 : -1) * totalSpan) / Math.max(8, count * 0.5)
    const close = open + step
    return {
      minuteBeforeWindowEnd: count - i,
      open,
      high: Math.max(open, close) + totalSpan * 0.04,
      low: Math.min(open, close) - totalSpan * 0.04,
      close,
      volume: i === 0 ? 450_000 : 25_000 + ((i * 7_919) % 20_000),
    }
  })
  const minRaw = Math.min(...raw.map((b) => b.low))
  const maxRaw = Math.max(...raw.map((b) => b.high))
  const scale = maxRaw > minRaw ? totalSpan / (maxRaw - minRaw) : 1
  const midRaw = (minRaw + maxRaw) / 2
  return raw.map((b) => ({
    ...b,
    open: base + (b.open - midRaw) * scale,
    high: base + (b.high - midRaw) * scale,
    low: base + (b.low - midRaw) * scale,
    close: base + (b.close - midRaw) * scale,
  }))
}

test('v60_focused expands calm liquid QQQ regimes while preserving honest bracket proportions', () => {
  for (const scenario of [
    { name: 'qqq-1001', count: 32, base: 520, rangeBps: 37, direction: 'LONG' as const, minMedian: 8 },
    { name: 'qqq-1316', count: 120, base: 521, rangeBps: 61, direction: 'SHORT' as const, minMedian: 4 },
  ]) {
    const bars = makeExactRangeBars(scenario.count, scenario.base, scenario.rangeBps, scenario.direction)
    const ref = bars.at(-1)!.close
    const stopPrice = scenario.direction === 'LONG' ? ref * 0.985 : ref * 1.015
    const vwapSeries = computeCausalSessionVwap(bars)
    const input = {
      referencePrice: ref,
      direction: scenario.direction,
      stopPrice,
      stopBps: 150,
      vwapSeries,
      lookbackStartIndex: Math.max(0, scenario.count - 30),
      lookbackEndIndex: scenario.count - 1,
      windowMinutes: scenario.count,
      lookbackStartMinuteBeforeWindowEnd: Math.min(30, scenario.count),
      lookbackEndMinuteBeforeWindowEnd: 1,
    }
    const before = Result.getOrThrow(renderXenonCandidateChart(bars, { ...input, geometry: 'v60' }))
    const after = Result.getOrThrow(renderXenonCandidateChart(bars, { ...input, geometry: 'v60_focused' }))
    const beforeMetrics = measureColoredPriceOccupancy(decodeIndexedPixels(before.png), before.projection.plot)
    const afterPixels = decodeIndexedPixels(after.png)
    const afterMetrics = measureColoredPriceOccupancy(afterPixels, after.projection.plot)

    expect(beforeMetrics.occupancyPx, scenario.name).toBeLessThan(60)
    expect(afterMetrics.occupancyPx, scenario.name).toBeGreaterThanOrEqual(180)
    expect(afterMetrics.medianColumnHeightPx, scenario.name).toBeGreaterThanOrEqual(scenario.minMedian)
    expect(after.projection.bracketPanel, scenario.name).toBeDefined()
    expect(after.projection.stopPriceY, scenario.name).toBeNull()
    expect(after.projection.targetPriceY, scenario.name).toBeNull()

    // Off-scale stop/target lines never render falsely clamped inside the primary zoomed plot.
    expect(
      countColorInRect(
        afterPixels,
        after.projection.plot.left,
        after.projection.plot.top,
        after.projection.plot.right,
        after.projection.plot.bottom,
        [PaletteIndex.StopCrimson, PaletteIndex.TargetEmerald],
      ),
      scenario.name,
    ).toBe(0)

    // Lookback band colors remain strictly confined to the primary plot.
    const bp = after.projection.bracketPanel!
    expect(
      countColorInRect(afterPixels, bp.left, bp.top, ANNOTATED_CHART_WIDTH - 1, bp.bottom, [
        PaletteIndex.StructFill,
        PaletteIndex.StructEdge,
      ]),
      scenario.name,
    ).toBe(0)

    // Bracket panel carries all three proportional levels and leaves the volume pane under it blank.
    expect(
      countColorInRect(afterPixels, bp.left + 1, bp.top, bp.right, bp.bottom, [PaletteIndex.RefBlue]),
    ).toBeGreaterThan(0)
    expect(
      countColorInRect(afterPixels, bp.left + 1, bp.top, bp.right, bp.bottom, [PaletteIndex.StopCrimson]),
    ).toBeGreaterThan(0)
    expect(
      countColorInRect(afterPixels, bp.left + 1, bp.top, bp.right, bp.bottom, [PaletteIndex.TargetEmerald]),
    ).toBeGreaterThan(0)
    expect(
      countColorInRect(
        afterPixels,
        bp.left,
        after.projection.volumePlot.top,
        bp.right,
        after.projection.volumePlot.bottom,
        [PaletteIndex.Up, PaletteIndex.Down, PaletteIndex.Ink],
      ),
    ).toBe(0)
    expect(after.byteLength).toBeLessThan(10_000)
  }
})

test('v60_focused uses unified mode on wide volatile tape, partial in-range levels, and honest 20bp floor on dead tape', () => {
  // Wide volatile 320bp range stays unified and byte-for-byte identical to v60.
  const volatileBars = makeExactRangeBars(120, 140, 320, 'LONG')
  const volRef = volatileBars.at(-1)!.close
  const volInput = {
    referencePrice: volRef,
    direction: 'LONG' as const,
    stopPrice: volRef * 0.985,
    stopBps: 150,
    vwapSeries: computeCausalSessionVwap(volatileBars),
    lookbackStartIndex: 90,
    lookbackEndIndex: 119,
    windowMinutes: 120,
    lookbackStartMinuteBeforeWindowEnd: 30,
    lookbackEndMinuteBeforeWindowEnd: 1,
  }
  const volV60 = Result.getOrThrow(renderXenonCandidateChart(volatileBars, { ...volInput, geometry: 'v60' }))
  const volFocused = Result.getOrThrow(
    renderXenonCandidateChart(volatileBars, { ...volInput, geometry: 'v60_focused' }),
  )
  expect(volFocused.projection.bracketPanel).toBeUndefined()
  expect(volFocused.png.equals(volV60.png)).toBe(true)

  // Moderate 153bp INTC-like range shows in-range stop in primary plot while keeping off-scale target only in bracket panel.
  const partialBars = makeExactRangeBars(63, 21, 153, 'LONG')
  const partialRef = partialBars.at(-1)!.close
  const partialChart = Result.getOrThrow(
    renderXenonCandidateChart(partialBars, {
      referencePrice: partialRef,
      direction: 'LONG',
      stopPrice: partialRef * 0.985,
      stopBps: 150,
      vwapSeries: computeCausalSessionVwap(partialBars),
      lookbackStartIndex: 32,
      lookbackEndIndex: 62,
      geometry: 'v60_focused',
      windowMinutes: 63,
      lookbackStartMinuteBeforeWindowEnd: 31,
      lookbackEndMinuteBeforeWindowEnd: 1,
    }),
  )
  const partialPixels = decodeIndexedPixels(partialChart.png)
  expect(partialChart.projection.bracketPanel).toBeDefined()
  expect(partialChart.projection.stopPriceY).not.toBeNull()
  expect(partialChart.projection.targetPriceY).toBeNull()
  expect(
    countColorInRect(
      partialPixels,
      partialChart.projection.plot.left,
      partialChart.projection.plot.top,
      partialChart.projection.plot.right,
      partialChart.projection.plot.bottom,
      [PaletteIndex.StopCrimson],
    ),
  ).toBeGreaterThan(0)
  expect(
    countColorInRect(
      partialPixels,
      partialChart.projection.plot.left,
      partialChart.projection.plot.top,
      partialChart.projection.plot.right,
      partialChart.projection.plot.bottom,
      [PaletteIndex.TargetEmerald],
    ),
  ).toBe(0)

  // Dead 0bp and 2bp single-tick tapes respect the 20bp honest minimum price span floor.
  for (const rangeBps of [0, 2]) {
    const deadBars =
      rangeBps === 0
        ? Array.from({ length: 40 }, (_, i) => ({
            minuteBeforeWindowEnd: 40 - i,
            open: 500,
            high: 500,
            low: 500,
            close: 500,
            volume: 100,
          }))
        : makeExactRangeBars(60, 500, rangeBps, 'LONG')
    const ref = deadBars.at(-1)!.close
    const deadChart = Result.getOrThrow(
      renderXenonCandidateChart(deadBars, {
        referencePrice: ref,
        direction: 'LONG',
        stopPrice: ref * 0.985,
        stopBps: 150,
        lookbackStartIndex: 10,
        lookbackEndIndex: deadBars.length - 1,
        geometry: 'v60_focused',
        windowMinutes: deadBars.length,
        lookbackStartMinuteBeforeWindowEnd: 30,
        lookbackEndMinuteBeforeWindowEnd: 1,
      }),
    )
    expect(deadChart.projection.maxPrice - deadChart.projection.minPrice).toBeGreaterThanOrEqual(
      ref * V60_FOCUSED_MIN_PRICE_SPAN_FRACTION,
    )
    const spanPx =
      Math.max(...deadChart.projection.bars.map((b) => b.lowY)) -
      Math.min(...deadChart.projection.bars.map((b) => b.highY))
    expect(spanPx).toBeLessThan(35)
  }
})

test('v60_focused isolates cache, keeps opening/gap invariants, and matches async prewarm bytes', async () => {
  const prior: VisualBar[] = Array.from({ length: 18 }, (_, i) => ({
    minuteBeforeWindowEnd: 22 - i,
    open: 100 + i * 0.02,
    high: 100.08 + i * 0.02,
    low: 99.92 + i * 0.02,
    close: 100.02 + i * 0.02,
    volume: 15_000,
  }))
  const today: VisualBar[] = [
    { minuteBeforeWindowEnd: 2, open: 100.45, high: 100.62, low: 100.42, close: 100.58, volume: 40_000 },
    { minuteBeforeWindowEnd: 1, open: 100.58, high: 100.75, low: 100.55, close: 100.71, volume: 38_000 },
  ]
  const bars = [...prior, ...today]
  const base = {
    referencePrice: 100.71,
    direction: 'LONG' as const,
    stopPrice: 100.71 * 0.985,
    stopBps: 150,
    sessionStartIndex: prior.length,
    lookbackStartIndex: prior.length,
    lookbackEndIndex: bars.length - 1,
    windowMinutes: 35,
    lookbackStartMinuteBeforeWindowEnd: 2,
    lookbackEndMinuteBeforeWindowEnd: 1,
  }
  const v59 = Result.getOrThrow(renderXenonCandidateChart(bars, base))
  const v60 = Result.getOrThrow(renderXenonCandidateChart(bars, { ...base, geometry: 'v60' }))
  const focusedInput = { ...base, geometry: 'v60_focused' as const }
  const { Effect } = await import('effect')
  await Effect.runPromise(prewarmXenonCandidateChartBatch([{ bars, input: focusedInput }]))
  const prewarmed = Result.getOrThrow(renderXenonCandidateChart(bars, focusedInput))
  const freshFocused = Result.getOrThrow(
    renderXenonCandidateChart(
      bars.map((b) => ({ ...b })),
      { ...focusedInput, stopPrice: base.stopPrice + 0.0001 },
    ),
  )

  expect(prewarmed.pngHash).not.toBe(v59.pngHash)
  expect(prewarmed.pngHash).not.toBe(v60.pngHash)
  expect(prewarmed.projection.bracketPanel).toBeDefined()
  expect(freshFocused.png.byteLength).toBeGreaterThan(0)
  // Verify sync/async deflate parity on identical uncached chart via sparse bars.
  const sparseBars = makeExactRangeBars(30, 200, 45, 'SHORT')
  const sparseRef = sparseBars.at(-1)!.close
  const sparseInput = {
    referencePrice: sparseRef,
    direction: 'SHORT' as const,
    stopPrice: sparseRef * 1.015,
    stopBps: 150,
    lookbackStartIndex: 10,
    lookbackEndIndex: 29,
    geometry: 'v60_focused' as const,
    windowMinutes: 30,
    lookbackStartMinuteBeforeWindowEnd: 20,
    lookbackEndMinuteBeforeWindowEnd: 1,
  }
  const syncRendered = Result.getOrThrow(renderXenonCandidateChart(sparseBars, sparseInput))
  await Effect.runPromise(prewarmXenonCandidateChartBatch([{ bars: sparseBars, input: sparseInput }]))
  const cachedRendered = Result.getOrThrow(renderXenonCandidateChart(sparseBars, sparseInput))
  expect(cachedRendered.png.equals(syncRendered.png)).toBe(true)

  const pixels = decodeIndexedPixels(prewarmed.png)
  const dividerX = Math.round(
    (prewarmed.projection.bars[prior.length - 1]!.x + prewarmed.projection.bars[prior.length]!.x) / 2,
  )
  expect(pixelAt(pixels, dividerX, prewarmed.projection.plot.top + 10)).toBe(PaletteIndex.Divider)
  expect(
    countColorInRect(
      pixels,
      prewarmed.projection.plot.left,
      prewarmed.projection.plot.top,
      dividerX - 2,
      prewarmed.projection.plot.bottom,
      [PaletteIndex.StructFill, PaletteIndex.StructEdge, PaletteIndex.VwapAmber],
    ),
  ).toBe(0)
})
