import * as zlib from 'node:zlib'
import { Effect, Result } from 'effect'

import { sha256 } from '../hash'
import { createInternalSlot } from '../internal-brand'
import type { VisualBar } from './chart-evidence'
import { JevContractError } from './contract'

export const ANNOTATED_CHART_WIDTH = 640 as const
export const ANNOTATED_CHART_HEIGHT = 384 as const
export const ANNOTATED_CHART_BIT_DEPTH = 4 as const
export const ANNOTATED_CHART_COLOR_TYPE = 3 as const

export const PaletteIndex = {
  Bg: 0,
  Ink: 1,
  Up: 2,
  Down: 3,
  RefBlue: 4,
  VwapAmber: 5,
  StopCrimson: 6,
  TargetEmerald: 7,
  StructFill: 8,
  StructEdge: 9,
  GridLight: 10,
  LongArrow: 11,
  ShortArrow: 12,
  PivotRing: 13,
  Divider: 14,
  AccentDark: 15,
} as const

export type PaletteIndexValue = (typeof PaletteIndex)[keyof typeof PaletteIndex]

export interface PaletteEntry {
  readonly index: PaletteIndexValue
  readonly name: string
  readonly rgb: readonly [number, number, number]
}

export const ANNOTATED_CHART_PALETTE: readonly PaletteEntry[] = Object.freeze([
  { index: PaletteIndex.Bg, name: 'bg', rgb: [255, 255, 255] },
  { index: PaletteIndex.Ink, name: 'ink', rgb: [68, 78, 88] },
  { index: PaletteIndex.Up, name: 'up', rgb: [16, 138, 104] },
  { index: PaletteIndex.Down, name: 'down', rgb: [196, 54, 64] },
  { index: PaletteIndex.RefBlue, name: 'refBlue', rgb: [24, 96, 214] },
  { index: PaletteIndex.VwapAmber, name: 'vwapAmber', rgb: [217, 130, 12] },
  { index: PaletteIndex.StopCrimson, name: 'stopCrimson', rgb: [212, 28, 36] },
  { index: PaletteIndex.TargetEmerald, name: 'targetEmerald', rgb: [14, 152, 72] },
  { index: PaletteIndex.StructFill, name: 'structFill', rgb: [232, 240, 254] },
  { index: PaletteIndex.StructEdge, name: 'structEdge', rgb: [86, 132, 224] },
  { index: PaletteIndex.GridLight, name: 'gridLight', rgb: [238, 241, 244] },
  { index: PaletteIndex.LongArrow, name: 'longArrow', rgb: [10, 118, 62] },
  { index: PaletteIndex.ShortArrow, name: 'shortArrow', rgb: [178, 20, 32] },
  { index: PaletteIndex.PivotRing, name: 'pivotRing', rgb: [28, 64, 152] },
  { index: PaletteIndex.Divider, name: 'divider', rgb: [168, 178, 188] },
  { index: PaletteIndex.AccentDark, name: 'accentDark', rgb: [32, 38, 46] },
])

export type AnnotatedChartDirection = 'LONG' | 'SHORT'

export const XENON_FAVORABLE_EXCURSION_DEFAULT_MULTIPLE = 1 as const
export const XENON_FAVORABLE_EXCURSION_MAX_MULTIPLE = 2.5 as const
export const XENON_CHART_MIN_STOP_BPS = 15 as const
export const XENON_CHART_MAX_STOP_BPS = 1_000 as const

export const computeXenonBoundedExcursionPrice = (
  referencePrice: number,
  direction: AnnotatedChartDirection,
  stopBps: number,
  multiple: number = XENON_FAVORABLE_EXCURSION_DEFAULT_MULTIPLE,
): number => {
  const offset = (referencePrice * stopBps * multiple) / 10_000
  return direction === 'LONG' ? referencePrice + offset : referencePrice - offset
}

export type AnnotatedChartGeometry = 'v59' | 'v60' | 'v60_focused'

export const V60_FOCUSED_MIN_PRICE_SPAN_FRACTION = 0.002 as const
export const V60_FOCUSED_BRACKET_STRETCH_RATIO = 1.35 as const
export const V60_FOCUSED_PRIMARY_PAD_FRACTION = 0.08 as const

export interface XenonCandidateChartInput {
  readonly referencePrice: number
  readonly sessionStartIndex?: number
  readonly vwapSeries?: readonly number[]
  readonly direction: AnnotatedChartDirection
  readonly stopPrice: number
  readonly stopBps: number
  readonly lookbackStartIndex: number
  readonly lookbackEndIndex: number
  readonly favorableExcursionPrice?: number
  readonly geometry?: AnnotatedChartGeometry
  readonly windowMinutes?: number
  readonly lookbackStartMinuteBeforeWindowEnd?: number
  readonly lookbackEndMinuteBeforeWindowEnd?: number
}

export interface AnnotatedBarProjection {
  readonly index: number
  readonly x: number
  readonly highY: number
  readonly lowY: number
  readonly bodyTop: number
  readonly bodyBottom: number
}

export interface AnnotatedChartProjection {
  readonly width: typeof ANNOTATED_CHART_WIDTH
  readonly height: typeof ANNOTATED_CHART_HEIGHT
  readonly plot: {
    readonly left: number
    readonly right: number
    readonly top: number
    readonly bottom: number
  }
  readonly volumePlot: {
    readonly top: number
    readonly bottom: number
  }
  readonly bodyWidth: number
  readonly minPrice: number
  readonly maxPrice: number
  readonly priceY: (price: number) => number
  readonly bars: readonly AnnotatedBarProjection[]
  readonly referencePriceY: number | null
  readonly stopPriceY: number | null
  readonly targetPriceY: number | null
  readonly bracketPanel?: {
    readonly left: number
    readonly right: number
    readonly top: number
    readonly bottom: number
    readonly minPrice: number
    readonly maxPrice: number
    readonly priceY: (price: number) => number
    readonly referencePriceY: number
    readonly stopPriceY: number
    readonly targetPriceY: number
    readonly viewportTopY: number
    readonly viewportBottomY: number
  }
}

export interface RenderedAnnotatedChart {
  readonly png: Buffer
  readonly pngHash: string
  readonly byteLength: number
  readonly width: typeof ANNOTATED_CHART_WIDTH
  readonly height: typeof ANNOTATED_CHART_HEIGHT
  readonly bitDepth: typeof ANNOTATED_CHART_BIT_DEPTH
  readonly colorType: typeof ANNOTATED_CHART_COLOR_TYPE
  readonly paletteSize: 16
  readonly projection: AnnotatedChartProjection
  readonly dataBase64: string
}

export interface DecodedIndexedPngInfo {
  readonly width: number
  readonly height: number
  readonly bitDepth: number
  readonly colorType: number
  readonly palette: readonly (readonly [number, number, number])[]
  readonly rawByteLength: number
  readonly colorCounts: readonly number[]
  readonly chunkTypes: readonly string[]
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const PLOT = Object.freeze({ left: 12, right: 604, top: 14, bottom: 264 })
const PRIMARY_SPLIT_PLOT = Object.freeze({ left: 12, right: 536, top: 14, bottom: 264 })
const BRACKET_PANEL = Object.freeze({ left: 548, right: 604, top: 14, bottom: 264 })
const DIVIDER_Y = 274
const VOLUME_PLOT = Object.freeze({ top: 282, bottom: 372 })
const RIGHT_BADGE_LEFT = 608
const RIGHT_BADGE_RIGHT = 615
const ARROW_CENTER_X = 626
const STRIDE = 1 + ANNOTATED_CHART_WIDTH / 2

const nativeCrc32 =
  'crc32' in zlib && typeof zlib.crc32 === 'function'
    ? (zlib.crc32 as (data: Uint8Array, value?: number) => number)
    : undefined

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, index) => {
  let crc = index
  for (let shift = 0; shift < 8; shift++) crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1
  return crc >>> 0
})

const crc32 = (data: Uint8Array): number => {
  if (nativeCrc32 !== undefined) return nativeCrc32(data) >>> 0
  let crc = 0xffffffff
  for (let i = 0; i < data.length; i++) {
    const byte = data[i] ?? 0
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

const pngChunk = (kind: string, payload: Buffer): Buffer => {
  const chunk = Buffer.allocUnsafe(12 + payload.length)
  chunk.writeUInt32BE(payload.length, 0)
  chunk.write(kind, 4, 4, 'ascii')
  payload.copy(chunk, 8)
  const check = crc32(chunk.subarray(4, 8 + payload.length))
  chunk.writeUInt32BE(check, 8 + payload.length)
  return chunk
}

const IHDR_CHUNK = (() => {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(ANNOTATED_CHART_WIDTH, 0)
  header.writeUInt32BE(ANNOTATED_CHART_HEIGHT, 4)
  header[8] = ANNOTATED_CHART_BIT_DEPTH
  header[9] = ANNOTATED_CHART_COLOR_TYPE
  header[10] = 0
  header[11] = 0
  header[12] = 0
  return pngChunk('IHDR', header)
})()

const PLTE_CHUNK = (() => {
  const payload = Buffer.alloc(ANNOTATED_CHART_PALETTE.length * 3)
  for (let i = 0; i < ANNOTATED_CHART_PALETTE.length; i++) {
    const entry = ANNOTATED_CHART_PALETTE[i]
    if (entry === undefined) continue
    payload[i * 3] = entry.rgb[0]
    payload[i * 3 + 1] = entry.rgb[1]
    payload[i * 3 + 2] = entry.rgb[2]
  }
  return pngChunk('PLTE', payload)
})()

const IEND_CHUNK = pngChunk('IEND', Buffer.alloc(0))

/**
 * Pure causal session VWAP across completed bars: bar `i` uses strictly `bars[0..i]`.
 * Falls back to cumulative mean typical price if all bars up to `i` have zero volume.
 * When rendering a trailing chart slice after >window bars into a session, prefer
 * `computeCausalSessionVwapFromHistory(fullSessionBars, visibleBars.length)` and pass
 * the resulting series in `XenonCandidateChartInput.vwapSeries`.
 */
export const computeCausalSessionVwap = (bars: readonly VisualBar[]): readonly number[] =>
  computeCausalSessionVwapFromHistory(bars, bars.length)

/**
 * Computes true cumulative session VWAP from full current-session bar history (starting at session open)
 * before slicing the trailing `visibleBarCount` values aligned to the chart window.
 */
export const computeCausalSessionVwapFromHistory = (
  sessionBars: readonly Pick<VisualBar, 'high' | 'low' | 'close' | 'volume'>[],
  visibleBarCount: number,
): readonly number[] => {
  if (sessionBars.length === 0 || visibleBarCount <= 0) return []
  const full: number[] = []
  let cumulativePv = 0
  let cumulativeVolume = 0
  let cumulativeTypical = 0
  for (let i = 0; i < sessionBars.length; i++) {
    const bar = sessionBars[i]
    if (bar === undefined) continue
    const typical = (bar.high + bar.low + bar.close) / 3
    cumulativeTypical += typical
    if (bar.volume > 0) {
      cumulativePv += typical * bar.volume
      cumulativeVolume += bar.volume
    }
    full.push(cumulativeVolume > 0 ? cumulativePv / cumulativeVolume : cumulativeTypical / (i + 1))
  }
  const sliceStart = Math.max(0, full.length - visibleBarCount)
  return full.slice(sliceStart)
}

const clampY = (y: number, top: number, bottom: number): number => Math.max(top, Math.min(bottom, y))

const v60TimeAxis = (
  firstMinute: number,
  windowMinutes?: number,
  plot: { readonly left: number; readonly right: number } = PLOT,
) => {
  const plotWidth = plot.right - plot.left
  const windowStartSlot = Math.max(firstMinute, windowMinutes ?? firstMinute)
  const timeRange = Math.max(1, windowStartSlot - 1)
  const bodyWidth = Math.max(1, Math.min(5, Math.floor(plotWidth / timeRange / 3)))
  const xPad = bodyWidth + 2
  const xLeft = plot.left + xPad
  const xRight = plot.right - xPad
  const usableWidth = Math.max(1, xRight - xLeft)
  const minuteX = (minuteBeforeWindowEnd: number): number =>
    windowStartSlot === 1
      ? xLeft + Math.round(usableWidth / 2)
      : xLeft + Math.round(((windowStartSlot - minuteBeforeWindowEnd) / timeRange) * usableWidth)
  return { bodyWidth, minuteX }
}

const clipSegmentToYRange = (
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  yMin: number,
  yMax: number,
): { readonly x0: number; readonly y0: number; readonly x1: number; readonly y1: number } | null => {
  if ((y0 < yMin && y1 < yMin) || (y0 > yMax && y1 > yMax)) return null
  if (y0 === y1) {
    const cy = clampY(Math.round(y0), yMin, yMax)
    return { x0: Math.round(x0), y0: cy, x1: Math.round(x1), y1: cy }
  }
  const dy = y1 - y0
  let t0 = 0
  let t1 = 1
  if (dy > 0) {
    t0 = Math.max(t0, (yMin - y0) / dy)
    t1 = Math.min(t1, (yMax - y0) / dy)
  } else {
    t0 = Math.max(t0, (yMax - y0) / dy)
    t1 = Math.min(t1, (yMin - y0) / dy)
  }
  if (t0 > t1) return null
  return {
    x0: Math.round(x0 + t0 * (x1 - x0)),
    y0: clampY(Math.round(y0 + t0 * dy), yMin, yMax),
    x1: Math.round(x0 + t1 * (x1 - x0)),
    y1: clampY(Math.round(y0 + t1 * dy), yMin, yMax),
  }
}

export const computeAnnotatedChartProjection = (
  bars: readonly VisualBar[],
  input?: XenonCandidateChartInput,
): AnnotatedChartProjection => {
  const first = bars[0]
  const last = bars.at(-1)
  if (first === undefined || last === undefined) {
    throw new RangeError('Cannot project an empty OHLCV chart')
  }

  let rawMin = Number.POSITIVE_INFINITY
  let rawMax = Number.NEGATIVE_INFINITY
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i]
    if (bar === undefined) continue
    if (bar.low < rawMin) rawMin = bar.low
    if (bar.high > rawMax) rawMax = bar.high
  }

  const includePrice = (price: number | undefined) => {
    if (price === undefined || !Number.isFinite(price) || price <= 0) return
    if (price < rawMin) rawMin = price
    if (price > rawMax) rawMax = price
  }

  const xenonTarget =
    input !== undefined
      ? (input.favorableExcursionPrice ??
        computeXenonBoundedExcursionPrice(input.referencePrice, input.direction, input.stopBps))
      : undefined

  const isV60Focused = input?.geometry === 'v60_focused'
  const isV60 = input?.geometry === 'v60' || isV60Focused
  let plot: AnnotatedChartProjection['plot'] = PLOT
  let minPrice: number
  let maxPrice: number
  let referencePriceY: number | null
  let stopPriceY: number | null
  let targetPriceY: number | null
  let bracketPanel: AnnotatedChartProjection['bracketPanel']
  const plotHeight = PLOT.bottom - PLOT.top

  if (isV60Focused && input !== undefined && xenonTarget !== undefined) {
    const tradeMin = Math.min(rawMin, input.referencePrice)
    const tradeMax = Math.max(rawMax, input.referencePrice)
    const rawTradeSpan = tradeMax - tradeMin
    const minHonestSpan = Math.max(input.referencePrice * V60_FOCUSED_MIN_PRICE_SPAN_FRACTION, 1e-6)
    let focusMin = tradeMin
    let focusMax = tradeMax
    if (input.vwapSeries !== undefined) {
      const vwapBase = Math.max(rawTradeSpan, minHonestSpan)
      const vwapFloor = tradeMin - vwapBase * 0.35
      const vwapCeil = tradeMax + vwapBase * 0.35
      for (let i = input.sessionStartIndex ?? 0; i < input.vwapSeries.length; i++) {
        const val = input.vwapSeries[i]
        if (val !== undefined && Number.isFinite(val) && val > 0 && val >= vwapFloor && val <= vwapCeil) {
          if (val < focusMin) focusMin = val
          if (val > focusMax) focusMax = val
        }
      }
    }
    const focusSpan = focusMax - focusMin
    const focusMid = (focusMin + focusMax) / 2
    const primaryRawMin = focusSpan < minHonestSpan ? focusMid - minHonestSpan / 2 : focusMin
    const primaryRawMax = focusSpan < minHonestSpan ? focusMid + minHonestSpan / 2 : focusMax
    const primaryRawSpan = primaryRawMax - primaryRawMin

    const fullRawMin = Math.min(focusMin, input.stopPrice, xenonTarget)
    const fullRawMax = Math.max(focusMax, input.stopPrice, xenonTarget)
    const fullRawSpan = fullRawMax - fullRawMin
    const bracketPad = fullRawSpan > 0 ? fullRawSpan * 0.04 : Math.max(fullRawMax * 0.001, 1e-6)
    const bracketMinPrice = fullRawMin - bracketPad
    const bracketMaxPrice = fullRawMax + bracketPad
    const bracketSpanPrice = bracketMaxPrice - bracketMinPrice
    const bracketPriceY = (price: number): number =>
      clampY(PLOT.top + Math.round(((bracketMaxPrice - price) / bracketSpanPrice) * plotHeight), PLOT.top, PLOT.bottom)

    const useBracketPanel = fullRawSpan > primaryRawSpan * V60_FOCUSED_BRACKET_STRETCH_RATIO
    if (!useBracketPanel) {
      plot = PLOT
      minPrice = bracketMinPrice
      maxPrice = bracketMaxPrice
      const spanPrice = maxPrice - minPrice
      const py = (price: number): number =>
        clampY(PLOT.top + Math.round(((maxPrice - price) / spanPrice) * plotHeight), PLOT.top, PLOT.bottom)
      referencePriceY = py(input.referencePrice)
      stopPriceY = py(input.stopPrice)
      targetPriceY = py(xenonTarget)
    } else {
      plot = PRIMARY_SPLIT_PLOT
      const primaryPad = primaryRawSpan * V60_FOCUSED_PRIMARY_PAD_FRACTION
      minPrice = primaryRawMin - primaryPad
      maxPrice = primaryRawMax + primaryPad
      const spanPrice = maxPrice - minPrice
      const py = (price: number): number =>
        clampY(plot.top + Math.round(((maxPrice - price) / spanPrice) * plotHeight), plot.top, plot.bottom)
      referencePriceY = py(input.referencePrice)
      stopPriceY = input.stopPrice >= minPrice && input.stopPrice <= maxPrice ? py(input.stopPrice) : null
      targetPriceY = xenonTarget >= minPrice && xenonTarget <= maxPrice ? py(xenonTarget) : null
      bracketPanel = {
        ...BRACKET_PANEL,
        minPrice: bracketMinPrice,
        maxPrice: bracketMaxPrice,
        priceY: bracketPriceY,
        referencePriceY: bracketPriceY(input.referencePrice),
        stopPriceY: bracketPriceY(input.stopPrice),
        targetPriceY: bracketPriceY(xenonTarget),
        viewportTopY: bracketPriceY(maxPrice),
        viewportBottomY: bracketPriceY(minPrice),
      }
    }
  } else {
    if (input !== undefined) {
      includePrice(input.referencePrice)
      includePrice(input.stopPrice)
      includePrice(xenonTarget)
      if (input.vwapSeries !== undefined) {
        if (isV60) {
          const tradeMin = rawMin
          const tradeMax = rawMax
          const tradeSpan = Math.max(tradeMax - tradeMin, input.referencePrice * 0.002)
          const vwapFloor = tradeMin - tradeSpan * 0.35
          const vwapCeil = tradeMax + tradeSpan * 0.35
          for (let i = input.sessionStartIndex ?? 0; i < input.vwapSeries.length; i++) {
            const val = input.vwapSeries[i]
            if (val !== undefined && Number.isFinite(val) && val > 0 && val >= vwapFloor && val <= vwapCeil) {
              includePrice(val)
            }
          }
        } else {
          for (let i = input.sessionStartIndex ?? 0; i < input.vwapSeries.length; i++) includePrice(input.vwapSeries[i])
        }
      }
    }
    const rawRange = rawMax - rawMin
    const pad = rawRange > 0 ? rawRange * 0.04 : Math.max(rawMax * 0.001, 1e-6)
    minPrice = rawMin - pad
    maxPrice = rawMax + pad
    const spanPrice = maxPrice - minPrice
    const py = (price: number): number =>
      clampY(PLOT.top + Math.round(((maxPrice - price) / spanPrice) * plotHeight), PLOT.top, PLOT.bottom)
    referencePriceY = input !== undefined ? py(input.referencePrice) : null
    stopPriceY = input !== undefined ? py(input.stopPrice) : null
    targetPriceY = xenonTarget !== undefined ? py(xenonTarget) : null
  }

  const spanPrice = maxPrice - minPrice
  const plotWidth = plot.right - plot.left

  const priceY = (price: number): number =>
    clampY(plot.top + Math.round(((maxPrice - price) / spanPrice) * plotHeight), plot.top, plot.bottom)

  const v60Axis = isV60 ? v60TimeAxis(first.minuteBeforeWindowEnd, input.windowMinutes, plot) : null
  const timeRange = Math.max(1, first.minuteBeforeWindowEnd - last.minuteBeforeWindowEnd)
  const effectiveSlots = Math.max(timeRange, Math.max(1, bars.length - 1))
  const bodyWidth =
    v60Axis !== null ? v60Axis.bodyWidth : Math.max(1, Math.min(5, Math.floor(plotWidth / effectiveSlots / 3)))

  const projectedBars: AnnotatedBarProjection[] = []
  for (let index = 0; index < bars.length; index++) {
    const bar = bars[index]
    if (bar === undefined) continue
    const x =
      v60Axis !== null
        ? v60Axis.minuteX(bar.minuteBeforeWindowEnd)
        : bars.length === 1
          ? plot.left + Math.round(plotWidth / 2)
          : plot.left + Math.round(((first.minuteBeforeWindowEnd - bar.minuteBeforeWindowEnd) / timeRange) * plotWidth)
    const openY = priceY(bar.open)
    const closeY = priceY(bar.close)
    projectedBars.push({
      index,
      x,
      highY: priceY(bar.high),
      lowY: priceY(bar.low),
      bodyTop: Math.min(openY, closeY),
      bodyBottom: Math.max(openY, closeY),
    })
  }

  return {
    width: ANNOTATED_CHART_WIDTH,
    height: ANNOTATED_CHART_HEIGHT,
    plot,
    volumePlot: VOLUME_PLOT,
    bodyWidth,
    minPrice,
    maxPrice,
    priceY,
    bars: projectedBars,
    referencePriceY,
    stopPriceY,
    targetPriceY,
    ...(bracketPanel === undefined ? {} : { bracketPanel }),
  }
}

const createIndexedCanvas = () => {
  // Zero-initialized: filter byte = 0 (None) on every row, every pixel = PaletteIndex.Bg (0).
  const raw = Buffer.alloc(STRIDE * ANNOTATED_CHART_HEIGHT)

  const setPixel = (x: number, y: number, color: PaletteIndexValue) => {
    if (x < 0 || x >= ANNOTATED_CHART_WIDTH || y < 0 || y >= ANNOTATED_CHART_HEIGHT) return
    const offset = y * STRIDE + 1 + (x >> 1)
    const existing = raw[offset] ?? 0
    raw[offset] = (x & 1) === 0 ? (existing & 0x0f) | (color << 4) : (existing & 0xf0) | (color & 0x0f)
  }

  const fillRect = (left: number, top: number, right: number, bottom: number, color: PaletteIndexValue) => {
    const x0 = Math.max(0, left <= right ? left : right)
    const x1 = Math.min(ANNOTATED_CHART_WIDTH - 1, left <= right ? right : left)
    const y0 = Math.max(0, top <= bottom ? top : bottom)
    const y1 = Math.min(ANNOTATED_CHART_HEIGHT - 1, top <= bottom ? bottom : top)
    if (x0 > x1 || y0 > y1) return
    const highMask = color << 4
    const lowMask = color & 0x0f
    const pairByte = highMask | lowMask
    const oddStart = (x0 & 1) === 1
    const oddEnd = (x1 & 1) === 0
    const fastStart = oddStart ? x0 + 1 : x0
    const fastEnd = oddEnd ? x1 - 1 : x1
    const hasFast = fastStart <= fastEnd
    const fastStartByte = 1 + (fastStart >> 1)
    const fastEndByte = 2 + (fastEnd >> 1)
    const leftEdgeByte = 1 + (x0 >> 1)
    const rightEdgeByte = 1 + (x1 >> 1)
    for (let y = y0; y <= y1; y++) {
      const rowBase = y * STRIDE
      if (oddStart) {
        const off = rowBase + leftEdgeByte
        raw[off] = (raw[off]! & 0xf0) | lowMask
      }
      if (hasFast) {
        raw.fill(pairByte, rowBase + fastStartByte, rowBase + fastEndByte)
      }
      if (oddEnd) {
        const off = rowBase + rightEdgeByte
        raw[off] = (raw[off]! & 0x0f) | highMask
      }
    }
  }

  const drawHorizontalDashed = (
    left: number,
    right: number,
    y: number,
    thickness: number,
    dashPx: number,
    gapPx: number,
    color: PaletteIndexValue,
  ) => {
    const period = dashPx + gapPx
    const top = y
    const bottom = y + Math.max(1, thickness) - 1
    for (let x = left; x <= right; x += period) {
      const dashEnd = Math.min(right, x + dashPx - 1)
      fillRect(x, top, dashEnd, bottom, color)
    }
  }

  const drawLine = (x0: number, y0: number, x1: number, y1: number, color: PaletteIndexValue, thickness = 1) => {
    let cx = x0
    let cy = y0
    const dx = Math.abs(x1 - x0)
    const dy = Math.abs(y1 - y0)
    const sx = x0 < x1 ? 1 : -1
    const sy = y0 < y1 ? 1 : -1
    let err = dx - dy
    const extra = thickness > 1 ? 1 : 0
    while (true) {
      setPixel(cx, cy, color)
      if (extra > 0) {
        setPixel(cx, cy + 1, color)
      }
      if (cx === x1 && cy === y1) break
      const e2 = err * 2
      if (e2 > -dy) {
        err -= dy
        cx += sx
      }
      if (e2 < dx) {
        err += dx
        cy += sy
      }
    }
  }

  const drawDiamond = (cx: number, cy: number, radius: number, color: PaletteIndexValue) => {
    for (let dy = -radius; dy <= radius; dy++) {
      const span = radius - Math.abs(dy)
      fillRect(cx - span, cy + dy, cx + span, cy + dy, color)
    }
  }

  const drawDirectionalArrow = (
    cx: number,
    fromY: number,
    toY: number,
    direction: AnnotatedChartDirection,
    color: PaletteIndexValue,
  ) => {
    const minSpan = 16
    const effectiveToY =
      direction === 'LONG'
        ? clampY(Math.min(toY, fromY - minSpan), PLOT.top + 6, PLOT.bottom - 6)
        : clampY(Math.max(toY, fromY + minSpan), PLOT.top + 6, PLOT.bottom - 6)
    const effectiveFromY =
      direction === 'LONG'
        ? clampY(Math.max(fromY, effectiveToY + minSpan), PLOT.top + 6, PLOT.bottom - 6)
        : clampY(Math.min(fromY, effectiveToY - minSpan), PLOT.top + 6, PLOT.bottom - 6)

    // Vertical shaft (3px wide for high visual salience)
    const shaftTop = direction === 'LONG' ? effectiveToY + 5 : effectiveFromY
    const shaftBottom = direction === 'LONG' ? effectiveFromY : effectiveToY - 5
    if (shaftTop <= shaftBottom) {
      fillRect(cx - 1, shaftTop, cx + 1, shaftBottom, color)
    }

    // Triangular arrowhead (height 6px, base width 11px)
    const headHeight = 6
    for (let step = 0; step < headHeight; step++) {
      const halfWidth = step
      const y = direction === 'LONG' ? effectiveToY + step : effectiveToY - step
      fillRect(cx - halfWidth, y, cx + halfWidth, y, color)
    }
  }

  return { raw, setPixel, fillRect, drawHorizontalDashed, drawLine, drawDiamond, drawDirectionalArrow }
}

const renderProjectedPng = (
  bars: readonly VisualBar[],
  projection: AnnotatedChartProjection,
  input?: XenonCandidateChartInput,
): Buffer => {
  const raw = renderProjectedScanlines(bars, projection, input)
  const compressed = zlib.deflateSync(raw, { level: 6 })
  return packIndexedPng(compressed)
}

const packIndexedPng = (compressed: Buffer): Buffer =>
  Buffer.concat([PNG_SIGNATURE, IHDR_CHUNK, PLTE_CHUNK, pngChunk('IDAT', compressed), IEND_CHUNK])

const deflateAsync = (raw: Buffer): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    zlib.deflate(raw, { level: 6 }, (error, buffer) => {
      if (error !== null) reject(error)
      else resolve(buffer)
    })
  })

const renderProjectedScanlinesV60 = (
  bars: readonly VisualBar[],
  projection: AnnotatedChartProjection,
  input: XenonCandidateChartInput,
): Buffer => {
  const canvas = createIndexedCanvas()
  const { bodyWidth, minPrice, maxPrice, plot, bracketPanel } = projection
  const plotHeight = plot.bottom - plot.top
  const spanPrice = maxPrice - minPrice
  const rawPriceY = (price: number): number => plot.top + ((maxPrice - price) / spanPrice) * plotHeight
  const sessionStart = input.sessionStartIndex ?? 0
  const dividerX =
    sessionStart > 0 ? Math.round((projection.bars[sessionStart - 1]!.x + projection.bars[sessionStart]!.x) / 2) : null

  // 1. Shaded causal lookback band (clamped right of prior-day divider, clock-aligned when minutes are provided)
  const first = bars[0]!
  const { minuteX } = v60TimeAxis(first.minuteBeforeWindowEnd, input.windowMinutes, plot)
  const xA =
    input.lookbackStartMinuteBeforeWindowEnd !== undefined
      ? minuteX(input.lookbackStartMinuteBeforeWindowEnd)
      : projection.bars[input.lookbackStartIndex]?.x
  const xB =
    input.lookbackEndMinuteBeforeWindowEnd !== undefined
      ? minuteX(input.lookbackEndMinuteBeforeWindowEnd)
      : projection.bars[input.lookbackEndIndex]?.x
  if (xA !== undefined && xB !== undefined) {
    const rawSpanLeft = Math.max(plot.left, Math.min(xA, xB) - bodyWidth - 2)
    const spanLeft = dividerX !== null ? Math.max(rawSpanLeft, dividerX + 2) : rawSpanLeft
    const spanRight = Math.min(plot.right, Math.max(xA, xB) + bodyWidth + 2)
    if (spanLeft <= spanRight) {
      canvas.fillRect(spanLeft, plot.top, spanRight, plot.bottom, PaletteIndex.StructFill)
      canvas.fillRect(spanLeft, plot.top, spanLeft, plot.bottom, PaletteIndex.StructEdge)
      canvas.fillRect(spanRight, plot.top, spanRight, plot.bottom, PaletteIndex.StructEdge)
    }
  }

  // 2. Subtle 25%/50%/75% horizontal plot reference lines (drawn over StructFill for continuity)
  for (const frac of [0.25, 0.5, 0.75]) {
    const gy = plot.top + Math.round(plotHeight * frac)
    canvas.drawHorizontalDashed(plot.left, plot.right, gy, 1, 2, 4, PaletteIndex.GridLight)
  }

  // 3. Horizontal pane divider and in-range reference/stop/target lines behind candles + prior-day divider
  canvas.fillRect(PLOT.left, DIVIDER_Y, ANNOTATED_CHART_WIDTH - 8, DIVIDER_Y, PaletteIndex.Divider)
  if (projection.referencePriceY !== null) {
    const refY = clampY(projection.referencePriceY, plot.top, plot.bottom - 1)
    canvas.drawHorizontalDashed(plot.left, plot.right, refY, 2, 6, 4, PaletteIndex.RefBlue)
    if (bracketPanel === undefined) {
      canvas.fillRect(RIGHT_BADGE_LEFT, refY - 1, RIGHT_BADGE_RIGHT, refY + 2, PaletteIndex.RefBlue)
    }
  }
  if (projection.stopPriceY !== null) {
    const stopY = clampY(projection.stopPriceY, plot.top, plot.bottom - 1)
    canvas.drawHorizontalDashed(plot.left, plot.right, stopY, 2, 8, 4, PaletteIndex.StopCrimson)
    if (bracketPanel === undefined) {
      canvas.fillRect(RIGHT_BADGE_LEFT, stopY - 2, RIGHT_BADGE_RIGHT, stopY + 3, PaletteIndex.StopCrimson)
    }
  }
  if (projection.targetPriceY !== null) {
    const targetY = clampY(projection.targetPriceY, plot.top, plot.bottom - 1)
    canvas.drawHorizontalDashed(plot.left, plot.right, targetY, 2, 5, 3, PaletteIndex.TargetEmerald)
    if (bracketPanel === undefined) {
      canvas.drawDiamond(RIGHT_BADGE_LEFT + 3, targetY, 3, PaletteIndex.TargetEmerald)
    }
  }
  if (dividerX !== null) {
    canvas.fillRect(dividerX - 1, plot.top, dividerX, VOLUME_PLOT.bottom, PaletteIndex.Divider)
  }

  // 5. Intraday causal VWAP (clipped to plot bounds, never bridged across multi-minute gaps)
  const vwapSeries = input.vwapSeries?.slice(sessionStart) ?? computeCausalSessionVwap(bars.slice(sessionStart))
  const vwapConnected = new Uint8Array(bars.length)
  for (let i = sessionStart + 1; i < projection.bars.length; i++) {
    const prevRaw = bars[i - 1]
    const currRaw = bars[i]
    if (prevRaw === undefined || currRaw === undefined) continue
    if (prevRaw.minuteBeforeWindowEnd - currRaw.minuteBeforeWindowEnd !== 1) continue
    const prevBar = projection.bars[i - 1]
    const currBar = projection.bars[i]
    const prevVwap = vwapSeries[i - sessionStart - 1]
    const currVwap = vwapSeries[i - sessionStart]
    if (
      prevBar === undefined ||
      currBar === undefined ||
      prevVwap === undefined ||
      currVwap === undefined ||
      !Number.isFinite(prevVwap) ||
      !Number.isFinite(currVwap)
    ) {
      continue
    }
    vwapConnected[i - 1] = 1
    vwapConnected[i] = 1
    const clipped = clipSegmentToYRange(
      prevBar.x,
      rawPriceY(prevVwap),
      currBar.x,
      rawPriceY(currVwap),
      plot.top,
      plot.bottom - 1,
    )
    if (clipped !== null) {
      canvas.drawLine(clipped.x0, clipped.y0, clipped.x1, clipped.y1, PaletteIndex.VwapAmber, 2)
    }
  }
  for (let i = sessionStart; i < projection.bars.length; i++) {
    if (vwapConnected[i] === 1) continue
    const proj = projection.bars[i]
    const vwap = vwapSeries[i - sessionStart]
    if (proj === undefined || vwap === undefined || !Number.isFinite(vwap)) continue
    const vy = rawPriceY(vwap)
    if (vy < plot.top || vy > plot.bottom - 1) continue
    const y = clampY(Math.round(vy), plot.top, plot.bottom - 1)
    canvas.fillRect(proj.x - bodyWidth, y, proj.x + bodyWidth, y + 1, PaletteIndex.VwapAmber)
  }

  // 6. Candles + Winsorized volume histogram (aligned to exact bar.x, drawn on top of dashed lines)
  let volumeMax = 0
  let barMin = Number.POSITIVE_INFINITY
  let barMax = Number.NEGATIVE_INFINITY
  const positiveVolumes: number[] = []
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i]
    if (bar === undefined) continue
    if (bar.low < barMin) barMin = bar.low
    if (bar.high > barMax) barMax = bar.high
    const vol = bar.volume
    if (vol > volumeMax) volumeMax = vol
    if (vol > 0) positiveVolumes.push(vol)
  }
  let volumeScaleMax = volumeMax
  if (positiveVolumes.length >= 6) {
    positiveVolumes.sort((a, b) => a - b)
    const p95 = positiveVolumes[Math.floor(0.95 * (positiveVolumes.length - 1))]!
    volumeScaleMax = Math.min(volumeMax, p95 * 2)
  }
  const volumeSpan = VOLUME_PLOT.bottom - VOLUME_PLOT.top

  for (let i = 0; i < projection.bars.length; i++) {
    const bar = bars[i]
    const proj = projection.bars[i]
    if (bar === undefined || proj === undefined) continue
    const color = bar.close > bar.open ? PaletteIndex.Up : bar.close < bar.open ? PaletteIndex.Down : PaletteIndex.Ink
    if (bar.high === bar.low) {
      canvas.fillRect(proj.x - bodyWidth, proj.bodyTop, proj.x + bodyWidth, proj.bodyTop, PaletteIndex.Ink)
    } else {
      canvas.fillRect(proj.x, proj.highY, proj.x, proj.lowY, PaletteIndex.Ink)
      const bodyBottom = proj.bodyBottom === proj.bodyTop ? Math.min(plot.bottom, proj.bodyTop + 1) : proj.bodyBottom
      canvas.fillRect(proj.x - bodyWidth, proj.bodyTop, proj.x + bodyWidth, bodyBottom, color)
    }
    if (volumeScaleMax > 0 && bar.volume > 0) {
      const clipped = bar.volume > volumeScaleMax
      const barHeight = Math.max(1, Math.round(Math.min(1, bar.volume / volumeScaleMax) * volumeSpan))
      canvas.fillRect(proj.x - bodyWidth, VOLUME_PLOT.bottom - barHeight, proj.x + bodyWidth, VOLUME_PLOT.bottom, color)
      if (clipped) {
        canvas.fillRect(
          proj.x - bodyWidth,
          VOLUME_PLOT.top,
          proj.x + bodyWidth,
          VOLUME_PLOT.top + 1,
          PaletteIndex.AccentDark,
        )
      }
    }
  }

  // 7. Last completed bar vertical alignment tick on the pane divider
  const lastProj = projection.bars.at(-1)
  if (lastProj !== undefined) {
    canvas.fillRect(lastProj.x - 1, DIVIDER_Y - 1, lastProj.x + 1, DIVIDER_Y + 1, PaletteIndex.AccentDark)
  }

  // 8. Proportional bracket panel (when primary plot zooms in) + right-edge badges + directional arrow
  if (bracketPanel !== undefined) {
    canvas.fillRect(plot.right, plot.top, plot.right, plot.bottom, PaletteIndex.Divider)
    canvas.fillRect(bracketPanel.left, bracketPanel.top, bracketPanel.left, bracketPanel.bottom, PaletteIndex.Divider)
    canvas.fillRect(bracketPanel.left, bracketPanel.top, bracketPanel.right, bracketPanel.top, PaletteIndex.GridLight)
    canvas.fillRect(
      bracketPanel.left,
      bracketPanel.bottom,
      bracketPanel.right,
      bracketPanel.bottom,
      PaletteIndex.GridLight,
    )

    // Viewport slice showing exact vertical fraction represented by the primary zoomed plot.
    const vpTop = clampY(bracketPanel.viewportTopY, bracketPanel.top, bracketPanel.bottom)
    const vpBot = clampY(bracketPanel.viewportBottomY, bracketPanel.top, bracketPanel.bottom)
    canvas.fillRect(bracketPanel.left + 1, vpTop, bracketPanel.right - 1, vpBot, PaletteIndex.GridLight)
    canvas.fillRect(bracketPanel.left + 1, vpTop, bracketPanel.right, vpTop, PaletteIndex.Divider)
    canvas.fillRect(bracketPanel.left + 1, vpBot, bracketPanel.right, vpBot, PaletteIndex.Divider)

    // Subtle zoom callout lines across the gutter connecting primary plot bounds to bracket viewport.
    canvas.drawLine(plot.right, plot.top, bracketPanel.left, vpTop, PaletteIndex.Divider, 1)
    canvas.drawLine(plot.right, plot.bottom, bracketPanel.left, vpBot, PaletteIndex.Divider, 1)

    // Proportional price range bar + latest close tick inside the bracket panel.
    const centerX = Math.floor((bracketPanel.left + bracketPanel.right) / 2)
    if (Number.isFinite(barMin) && Number.isFinite(barMax)) {
      const rangeTop = clampY(bracketPanel.priceY(barMax), bracketPanel.top, bracketPanel.bottom)
      const rangeBottom = clampY(bracketPanel.priceY(barMin), bracketPanel.top, bracketPanel.bottom)
      canvas.fillRect(centerX - 3, rangeTop, centerX + 3, rangeBottom, PaletteIndex.Ink)
    }
    const lastBar = bars.at(-1)
    if (lastBar !== undefined) {
      const closeColor =
        lastBar.close > lastBar.open
          ? PaletteIndex.Up
          : lastBar.close < lastBar.open
            ? PaletteIndex.Down
            : PaletteIndex.Ink
      const closeY = clampY(bracketPanel.priceY(lastBar.close), bracketPanel.top, bracketPanel.bottom - 1)
      canvas.fillRect(centerX - 6, closeY, centerX + 6, closeY + 1, closeColor)
    }

    const bpRefY = clampY(bracketPanel.referencePriceY, bracketPanel.top, bracketPanel.bottom - 1)
    canvas.drawHorizontalDashed(bracketPanel.left + 1, bracketPanel.right, bpRefY, 2, 5, 3, PaletteIndex.RefBlue)
    canvas.fillRect(RIGHT_BADGE_LEFT, bpRefY - 1, RIGHT_BADGE_RIGHT, bpRefY + 2, PaletteIndex.RefBlue)

    const bpStopY = clampY(bracketPanel.stopPriceY, bracketPanel.top, bracketPanel.bottom - 1)
    canvas.drawHorizontalDashed(bracketPanel.left + 1, bracketPanel.right, bpStopY, 2, 6, 3, PaletteIndex.StopCrimson)
    canvas.fillRect(RIGHT_BADGE_LEFT, bpStopY - 2, RIGHT_BADGE_RIGHT, bpStopY + 3, PaletteIndex.StopCrimson)

    const bpTargetY = clampY(bracketPanel.targetPriceY, bracketPanel.top, bracketPanel.bottom - 1)
    canvas.drawHorizontalDashed(
      bracketPanel.left + 1,
      bracketPanel.right,
      bpTargetY,
      2,
      4,
      3,
      PaletteIndex.TargetEmerald,
    )
    canvas.drawDiamond(RIGHT_BADGE_LEFT + 3, bpTargetY, 3, PaletteIndex.TargetEmerald)

    const arrowColor = input.direction === 'LONG' ? PaletteIndex.LongArrow : PaletteIndex.ShortArrow
    canvas.drawDirectionalArrow(
      ARROW_CENTER_X,
      bracketPanel.referencePriceY,
      bracketPanel.targetPriceY,
      input.direction,
      arrowColor,
    )
  } else if (projection.referencePriceY !== null && projection.targetPriceY !== null) {
    const arrowColor = input.direction === 'LONG' ? PaletteIndex.LongArrow : PaletteIndex.ShortArrow
    canvas.drawDirectionalArrow(
      ARROW_CENTER_X,
      projection.referencePriceY,
      projection.targetPriceY,
      input.direction,
      arrowColor,
    )
  }

  return canvas.raw
}

const renderProjectedScanlines = (
  bars: readonly VisualBar[],
  projection: AnnotatedChartProjection,
  input?: XenonCandidateChartInput,
): Buffer => {
  if (input?.geometry === 'v60' || input?.geometry === 'v60_focused') {
    return renderProjectedScanlinesV60(bars, projection, input)
  }
  const canvas = createIndexedCanvas()
  const { bodyWidth, priceY } = projection

  // 1. Subtle 25%/50%/75% horizontal plot reference lines
  const plotHeight = PLOT.bottom - PLOT.top
  for (const frac of [0.25, 0.5, 0.75]) {
    const gy = PLOT.top + Math.round(plotHeight * frac)
    canvas.drawHorizontalDashed(PLOT.left, PLOT.right, gy, 1, 2, 4, PaletteIndex.GridLight)
  }

  // 2. Shaded causal lookback span background (behind candles for maximum readability)
  if (input !== undefined) {
    const startBar = projection.bars[input.lookbackStartIndex]
    const endBar = projection.bars[input.lookbackEndIndex]
    if (startBar !== undefined && endBar !== undefined) {
      const spanLeft = Math.max(PLOT.left, Math.min(startBar.x, endBar.x) - bodyWidth - 2)
      const spanRight = Math.min(PLOT.right, Math.max(startBar.x, endBar.x) + bodyWidth + 2)
      canvas.fillRect(spanLeft, PLOT.top, spanRight, PLOT.bottom, PaletteIndex.StructFill)
      canvas.fillRect(spanLeft, PLOT.top, spanLeft, PLOT.bottom, PaletteIndex.StructEdge)
      canvas.fillRect(spanRight, PLOT.top, spanRight, PLOT.bottom, PaletteIndex.StructEdge)
    }
  }

  // 3. Intraday causal VWAP polyline (2px solid amber)
  const sessionStart = input?.sessionStartIndex ?? 0
  if (sessionStart > 0) {
    const x = Math.round((projection.bars[sessionStart - 1]!.x + projection.bars[sessionStart]!.x) / 2)
    canvas.fillRect(x - 1, PLOT.top, x, VOLUME_PLOT.bottom, PaletteIndex.Divider)
  }
  const vwapSeries = input?.vwapSeries?.slice(sessionStart) ?? computeCausalSessionVwap(bars.slice(sessionStart))
  for (let i = sessionStart + 1; i < projection.bars.length; i++) {
    const prevBar = projection.bars[i - 1]
    const currBar = projection.bars[i]
    const prevVwap = vwapSeries[i - sessionStart - 1]
    const currVwap = vwapSeries[i - sessionStart]
    if (
      prevBar === undefined ||
      currBar === undefined ||
      prevVwap === undefined ||
      currVwap === undefined ||
      !Number.isFinite(prevVwap) ||
      !Number.isFinite(currVwap)
    )
      continue
    canvas.drawLine(prevBar.x, priceY(prevVwap), currBar.x, priceY(currVwap), PaletteIndex.VwapAmber, 2)
  }

  // 4. Candles + volume pane divider + volume histogram
  let volumeMax = 0
  for (let i = 0; i < bars.length; i++) {
    const vol = bars[i]?.volume ?? 0
    if (vol > volumeMax) volumeMax = vol
  }
  const volumeSpan = VOLUME_PLOT.bottom - VOLUME_PLOT.top
  canvas.fillRect(PLOT.left, DIVIDER_Y, ANNOTATED_CHART_WIDTH - 8, DIVIDER_Y, PaletteIndex.Divider)

  for (let i = 0; i < projection.bars.length; i++) {
    const bar = bars[i]
    const proj = projection.bars[i]
    if (bar === undefined || proj === undefined) continue
    const color = bar.close >= bar.open ? PaletteIndex.Up : PaletteIndex.Down
    // Crisp centered wick
    canvas.fillRect(proj.x, proj.highY, proj.x, proj.lowY, PaletteIndex.Ink)
    // Candle body (at least 2px height so dojis stay razor-sharp)
    const bodyBottom = proj.bodyBottom === proj.bodyTop ? Math.min(PLOT.bottom, proj.bodyTop + 1) : proj.bodyBottom
    canvas.fillRect(proj.x - bodyWidth, proj.bodyTop, proj.x + bodyWidth, bodyBottom, color)
    // Volume bar
    if (volumeMax > 0 && bar.volume > 0) {
      const barHeight = Math.max(1, Math.round((bar.volume / volumeMax) * volumeSpan))
      canvas.fillRect(proj.x - bodyWidth, VOLUME_PLOT.bottom - barHeight, proj.x + bodyWidth, VOLUME_PLOT.bottom, color)
    }
  }

  // 5. Horizontal bid/reference price line (2px blue dashed + right-edge marker)
  if (projection.referencePriceY !== null) {
    const refY = clampY(projection.referencePriceY, PLOT.top, PLOT.bottom - 1)
    canvas.drawHorizontalDashed(PLOT.left, PLOT.right, refY, 2, 6, 4, PaletteIndex.RefBlue)
    canvas.fillRect(RIGHT_BADGE_LEFT, refY - 1, RIGHT_BADGE_RIGHT, refY + 2, PaletteIndex.RefBlue)
  }

  // 6. Exact stop line (2px crimson dashed + right-edge square badge)
  if (projection.stopPriceY !== null) {
    const stopY = clampY(projection.stopPriceY, PLOT.top, PLOT.bottom - 1)
    canvas.drawHorizontalDashed(PLOT.left, PLOT.right, stopY, 2, 8, 4, PaletteIndex.StopCrimson)
    canvas.fillRect(RIGHT_BADGE_LEFT, stopY - 2, RIGHT_BADGE_RIGHT, stopY + 3, PaletteIndex.StopCrimson)
  }

  // 7. Exact target line (2px emerald dashed + right-edge diamond badge)
  if (projection.targetPriceY !== null) {
    const targetY = clampY(projection.targetPriceY, PLOT.top, PLOT.bottom - 1)
    canvas.drawHorizontalDashed(PLOT.left, PLOT.right, targetY, 2, 5, 3, PaletteIndex.TargetEmerald)
    canvas.drawDiamond(RIGHT_BADGE_LEFT + 3, targetY, 3, PaletteIndex.TargetEmerald)
  }

  // 8. Directional arrow/cue
  if (input !== undefined && projection.referencePriceY !== null && projection.targetPriceY !== null) {
    const arrowColor = input.direction === 'LONG' ? PaletteIndex.LongArrow : PaletteIndex.ShortArrow
    canvas.drawDirectionalArrow(
      ARROW_CENTER_X,
      projection.referencePriceY,
      projection.targetPriceY,
      input.direction,
      arrowColor,
    )
  }

  return canvas.raw
}

interface CachedXenonChart {
  readonly png: Buffer
  readonly pngHash: string
  readonly dataBase64: string
  readonly bytes: number
}

const XENON_CHART_CACHE_MAX_ENTRIES = 256
const XENON_CHART_CACHE_MAX_BYTES = 8 * 1024 * 1024
const xenonChartCache = new Map<string, CachedXenonChart>()
let xenonChartCacheBytes = 0

const getCachedXenonChart = (key: string): CachedXenonChart | undefined => {
  const entry = xenonChartCache.get(key)
  if (entry === undefined) return undefined
  xenonChartCache.delete(key)
  xenonChartCache.set(key, entry)
  return entry
}

const setCachedXenonChart = (key: string, png: Buffer, pngHash: string, dataBase64: string): void => {
  const existing = xenonChartCache.get(key)
  if (existing !== undefined) {
    xenonChartCacheBytes -= existing.bytes
    xenonChartCache.delete(key)
  }
  const bytes = png.byteLength + 2 * (key.length + pngHash.length + dataBase64.length)
  if (bytes > XENON_CHART_CACHE_MAX_BYTES) return
  while (
    xenonChartCache.size >= XENON_CHART_CACHE_MAX_ENTRIES ||
    xenonChartCacheBytes + bytes > XENON_CHART_CACHE_MAX_BYTES
  ) {
    const oldest = xenonChartCache.entries().next().value
    if (oldest === undefined) break
    xenonChartCache.delete(oldest[0])
    xenonChartCacheBytes -= oldest[1].bytes
  }
  xenonChartCache.set(key, { png, pngHash, dataBase64, bytes })
  xenonChartCacheBytes += bytes
}

const xenonChartCacheKey = (
  bars: readonly VisualBar[],
  input: XenonCandidateChartInput,
  favorableExcursionPrice: number,
): string => {
  const barTuple: number[] = []
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i]!
    barTuple.push(bar.minuteBeforeWindowEnd, bar.open, bar.high, bar.low, bar.close, bar.volume)
  }
  return sha256(
    JSON.stringify([
      barTuple,
      input.referencePrice,
      input.sessionStartIndex ?? 0,
      input.vwapSeries ?? null,
      input.direction,
      input.stopPrice,
      input.stopBps,
      input.lookbackStartIndex,
      input.lookbackEndIndex,
      favorableExcursionPrice,
      ...(input.geometry === 'v60' || input.geometry === 'v60_focused'
        ? [
            input.geometry,
            input.windowMinutes ?? null,
            input.lookbackStartMinuteBeforeWindowEnd ?? null,
            input.lookbackEndMinuteBeforeWindowEnd ?? null,
          ]
        : []),
    ]),
  )
}

const isPositiveFinite = (value: number): boolean => Number.isFinite(value) && value > 0

export const validateXenonCandidateChart = (
  bars: readonly VisualBar[],
  input: XenonCandidateChartInput,
): Result.Result<number, JevContractError> => {
  if (
    input.geometry !== undefined &&
    input.geometry !== 'v59' &&
    input.geometry !== 'v60' &&
    input.geometry !== 'v60_focused'
  ) {
    return Result.fail(new JevContractError({ message: 'Annotated chart geometry must be v59, v60, or v60_focused' }))
  }
  if (bars.length === 0 || bars.length > 120) {
    return Result.fail(new JevContractError({ message: 'Annotated chart requires between 1 and 120 completed bars' }))
  }
  let previousMinute = Number.POSITIVE_INFINITY
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i]
    if (
      bar === undefined ||
      !Number.isInteger(bar.minuteBeforeWindowEnd) ||
      bar.minuteBeforeWindowEnd < 1 ||
      bar.minuteBeforeWindowEnd > 120 ||
      bar.minuteBeforeWindowEnd >= previousMinute ||
      !isPositiveFinite(bar.open) ||
      !isPositiveFinite(bar.high) ||
      !isPositiveFinite(bar.low) ||
      !isPositiveFinite(bar.close) ||
      bar.high < Math.max(bar.open, bar.close, bar.low) ||
      bar.low > Math.min(bar.open, bar.close) ||
      !Number.isFinite(bar.volume) ||
      bar.volume < 0
    ) {
      return Result.fail(
        new JevContractError({ message: 'Annotated chart bars are malformed, unordered, or impossible' }),
      )
    }
    previousMinute = bar.minuteBeforeWindowEnd
  }
  if (
    input.windowMinutes !== undefined &&
    (!Number.isInteger(input.windowMinutes) ||
      input.windowMinutes < bars[0]!.minuteBeforeWindowEnd ||
      input.windowMinutes > 120)
  ) {
    return Result.fail(new JevContractError({ message: 'Annotated chart windowMinutes is out of bounds' }))
  }
  const hasStartMin = input.lookbackStartMinuteBeforeWindowEnd !== undefined
  const hasEndMin = input.lookbackEndMinuteBeforeWindowEnd !== undefined
  if (hasStartMin !== hasEndMin) {
    return Result.fail(
      new JevContractError({ message: 'Annotated chart lookback minute bounds must both be provided' }),
    )
  }
  if (hasStartMin && hasEndMin) {
    const effectiveWindow = input.windowMinutes ?? bars[0]!.minuteBeforeWindowEnd
    const startMin = input.lookbackStartMinuteBeforeWindowEnd!
    const endMin = input.lookbackEndMinuteBeforeWindowEnd!
    if (
      !Number.isInteger(startMin) ||
      !Number.isInteger(endMin) ||
      endMin < 1 ||
      startMin < endMin ||
      startMin > effectiveWindow
    ) {
      return Result.fail(new JevContractError({ message: 'Annotated chart lookback minute bounds are invalid' }))
    }
    const sessionStart = input.sessionStartIndex ?? 0
    if (
      Number.isInteger(sessionStart) &&
      sessionStart > 0 &&
      sessionStart < bars.length &&
      startMin > bars[sessionStart]!.minuteBeforeWindowEnd
    ) {
      return Result.fail(
        new JevContractError({ message: 'Annotated chart lookback cannot extend before sessionStartIndex' }),
      )
    }
  }
  if (!isPositiveFinite(input.referencePrice)) {
    return Result.fail(new JevContractError({ message: 'Annotated chart referencePrice must be positive finite' }))
  }
  if (input.vwapSeries !== undefined) {
    if (input.vwapSeries.length !== bars.length) {
      return Result.fail(new JevContractError({ message: 'Annotated chart vwapSeries length must match bars length' }))
    }
    for (let i = 0; i < input.vwapSeries.length; i++) {
      const val = input.vwapSeries[i]
      if (val === undefined || !isPositiveFinite(val)) {
        return Result.fail(
          new JevContractError({ message: 'Annotated chart vwapSeries entries must be positive finite' }),
        )
      }
    }
  }
  if (
    !isPositiveFinite(input.stopPrice) ||
    !Number.isFinite(input.stopBps) ||
    input.stopBps < XENON_CHART_MIN_STOP_BPS ||
    input.stopBps > XENON_CHART_MAX_STOP_BPS ||
    !Number.isInteger(input.lookbackStartIndex) ||
    !Number.isInteger(input.lookbackEndIndex) ||
    (input.sessionStartIndex !== undefined &&
      (!Number.isInteger(input.sessionStartIndex) || input.sessionStartIndex < 0)) ||
    input.lookbackStartIndex < (input.sessionStartIndex ?? 0) ||
    input.lookbackEndIndex < input.lookbackStartIndex ||
    input.lookbackEndIndex >= bars.length
  ) {
    return Result.fail(new JevContractError({ message: 'Annotated chart XENON_CANDIDATE overlay is invalid' }))
  }
  const favorableExcursionPrice =
    input.favorableExcursionPrice ??
    computeXenonBoundedExcursionPrice(input.referencePrice, input.direction, input.stopBps)
  if (!isPositiveFinite(favorableExcursionPrice)) {
    return Result.fail(
      new JevContractError({ message: 'XENON_CANDIDATE favorableExcursionPrice must be positive finite' }),
    )
  }
  if (
    input.direction === 'LONG' &&
    !(input.stopPrice < input.referencePrice && input.referencePrice < favorableExcursionPrice)
  ) {
    return Result.fail(
      new JevContractError({ message: 'LONG XENON_CANDIDATE chart requires stop < reference < excursion' }),
    )
  }
  if (
    input.direction === 'SHORT' &&
    !(favorableExcursionPrice < input.referencePrice && input.referencePrice < input.stopPrice)
  ) {
    return Result.fail(
      new JevContractError({ message: 'SHORT XENON_CANDIDATE chart requires excursion < reference < stop' }),
    )
  }
  const maxExcursionFraction = (input.stopBps * XENON_FAVORABLE_EXCURSION_MAX_MULTIPLE) / 10_000 + 1e-9
  const actualExcursionFraction = Math.abs(favorableExcursionPrice - input.referencePrice) / input.referencePrice
  if (actualExcursionFraction > maxExcursionFraction) {
    return Result.fail(
      new JevContractError({
        message:
          'XENON_CANDIDATE favorableExcursionPrice exceeds bounded excursion limit (never pass 15% safety TP ceiling)',
      }),
    )
  }

  return Result.succeed(favorableExcursionPrice)
}

/**
 * Concurrently renders and caches 4-bit indexed PNGs for a batch of valid Xenon charts using
 * libuv's async zlib threadpool. Output bytes are bit-for-bit identical to `deflateSync`.
 * Invalid entries are skipped so callers continue to enforce fail-closed validation.
 */
export const prewarmXenonCandidateChartBatch = (
  entries: readonly { readonly bars: readonly VisualBar[]; readonly input: XenonCandidateChartInput }[],
): Effect.Effect<void> => {
  const uniqueMissing = new Map<
    string,
    {
      readonly bars: readonly VisualBar[]
      readonly input: XenonCandidateChartInput
      readonly projection: AnnotatedChartProjection
    }
  >()
  for (const entry of entries) {
    const validated = validateXenonCandidateChart(entry.bars, entry.input)
    if (Result.isFailure(validated)) continue
    const key = xenonChartCacheKey(entry.bars, entry.input, validated.success)
    if (getCachedXenonChart(key) !== undefined || uniqueMissing.has(key)) continue
    const projection = computeAnnotatedChartProjection(entry.bars, entry.input)
    uniqueMissing.set(key, { bars: entry.bars, input: entry.input, projection })
  }
  if (uniqueMissing.size === 0) return Effect.void
  const pending = [...uniqueMissing.entries()]
  return Effect.tryPromise({
    try: () =>
      Promise.all(
        pending.map(async ([key, { bars, input, projection }]) => {
          const raw = renderProjectedScanlines(bars, projection, input)
          const compressed = await deflateAsync(raw)
          const png = packIndexedPng(compressed)
          setCachedXenonChart(key, png, sha256(png), png.toString('base64'))
        }),
      ).then(() => undefined),
    catch: () => undefined,
  }).pipe(Effect.ignore)
}

const verifiedRenderedPngSlot = createInternalSlot<{
  readonly pngHash: string
  readonly dataBase64: string
}>('bayn.jev.verifiedRenderedAnnotatedChartPng')

/**
 * Returns the authentic SHA-256 digest and base64 payload attached to a `RenderedAnnotatedChart`
 * minted by `renderXenonCandidateChart`, or `undefined` for forged, cloned, or proxied objects.
 */
export const readVerifiedRenderedChartPng = (
  value: unknown,
): { readonly pngHash: string; readonly dataBase64: string } | undefined => verifiedRenderedPngSlot.get(value)

const buildRenderedAnnotatedChart = (
  png: Buffer,
  pngHash: string,
  dataBase64: string,
  projection: AnnotatedChartProjection,
): RenderedAnnotatedChart => {
  const rendered: RenderedAnnotatedChart = {
    png: Buffer.from(png),
    pngHash,
    byteLength: png.byteLength,
    width: ANNOTATED_CHART_WIDTH,
    height: ANNOTATED_CHART_HEIGHT,
    bitDepth: ANNOTATED_CHART_BIT_DEPTH,
    colorType: ANNOTATED_CHART_COLOR_TYPE,
    paletteSize: 16,
    projection,
    dataBase64,
  }
  verifiedRenderedPngSlot.attach(rendered, { pngHash, dataBase64 })
  return rendered
}

/**
 * Pure deterministic 4-bit indexed PNG renderer (colorType 3, 16-color PLTE, 640x384)
 * for `XENON_CANDIDATE` charts with bounded favorable excursion reference.
 */
export const renderXenonCandidateChart = (
  bars: readonly VisualBar[],
  input: XenonCandidateChartInput,
): Result.Result<RenderedAnnotatedChart, JevContractError> => {
  const validated = validateXenonCandidateChart(bars, input)
  if (Result.isFailure(validated)) return Result.fail(validated.failure)
  const key = xenonChartCacheKey(bars, input, validated.success)
  const projection = computeAnnotatedChartProjection(bars, input)
  const cached = getCachedXenonChart(key)
  if (cached !== undefined) {
    return Result.succeed(buildRenderedAnnotatedChart(cached.png, cached.pngHash, cached.dataBase64, projection))
  }
  const png = renderProjectedPng(bars, projection, input)
  const pngHash = sha256(png)
  const dataBase64 = png.toString('base64')
  setCachedXenonChart(key, png, pngHash, dataBase64)
  return Result.succeed(buildRenderedAnnotatedChart(png, pngHash, dataBase64, projection))
}

/**
 * Verifies PNG signature, per-chunk CRC32, IHDR, PLTE, IDAT decompression, and palette pixel counts.
 */
export const inspectIndexedPng = (png: Uint8Array): Result.Result<DecodedIndexedPngInfo, JevContractError> => {
  if (png.byteLength < 33) {
    return Result.fail(new JevContractError({ message: 'PNG buffer is too short' }))
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (png[i] !== PNG_SIGNATURE[i]) {
      return Result.fail(new JevContractError({ message: 'Invalid PNG signature' }))
    }
  }
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
  let offset = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  const palette: [number, number, number][] = []
  const idatChunks: Uint8Array[] = []
  const chunkTypes: string[] = []

  while (offset + 12 <= png.byteLength) {
    const length = view.getUint32(offset, false)
    if (offset + 12 + length > png.byteLength) {
      return Result.fail(new JevContractError({ message: 'Truncated PNG chunk' }))
    }
    const typeBytes = png.subarray(offset + 4, offset + 8)
    const kind = Buffer.from(typeBytes).toString('ascii')
    const payload = png.subarray(offset + 8, offset + 8 + length)
    const expectedCrc = view.getUint32(offset + 8 + length, false)
    const actualCrc = crc32(png.subarray(offset + 4, offset + 8 + length))
    if (actualCrc !== expectedCrc) {
      return Result.fail(new JevContractError({ message: `PNG CRC mismatch in ${kind} chunk` }))
    }
    chunkTypes.push(kind)

    if (kind === 'IHDR') {
      if (length !== 13) {
        return Result.fail(new JevContractError({ message: 'Invalid IHDR length' }))
      }
      const hdrView = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
      width = hdrView.getUint32(0, false)
      height = hdrView.getUint32(4, false)
      bitDepth = payload[8] ?? 0
      colorType = payload[9] ?? 0
    } else if (kind === 'PLTE') {
      if (length % 3 !== 0 || length === 0) {
        return Result.fail(new JevContractError({ message: 'Invalid PLTE length' }))
      }
      for (let i = 0; i < length; i += 3) {
        palette.push([payload[i] ?? 0, payload[i + 1] ?? 0, payload[i + 2] ?? 0])
      }
    } else if (kind === 'IDAT') {
      idatChunks.push(payload)
    } else if (kind === 'IEND') {
      offset += 12 + length
      break
    }
    offset += 12 + length
  }

  if (width <= 0 || height <= 0 || bitDepth !== 4 || colorType !== 3 || palette.length === 0) {
    return Result.fail(new JevContractError({ message: 'PNG is not a valid 4-bit indexed image' }))
  }

  let inflated: Buffer
  try {
    inflated = zlib.inflateSync(Buffer.concat(idatChunks))
  } catch (cause) {
    return Result.fail(new JevContractError({ message: 'Unable to inflate PNG IDAT stream', cause }))
  }

  const expectedStride = 1 + Math.ceil(width / 2)
  if (inflated.byteLength !== expectedStride * height) {
    return Result.fail(new JevContractError({ message: 'Inflated PNG scanline length mismatch' }))
  }

  const colorCounts = Array.from({ length: 16 }, () => 0)
  for (let y = 0; y < height; y++) {
    const rowStart = y * expectedStride
    if (inflated[rowStart] !== 0) {
      return Result.fail(new JevContractError({ message: 'Unexpected non-zero PNG scanline filter' }))
    }
    for (let x = 0; x < width; x++) {
      const byte = inflated[rowStart + 1 + (x >> 1)] ?? 0
      const index = (x & 1) === 0 ? (byte >> 4) & 0x0f : byte & 0x0f
      colorCounts[index] = (colorCounts[index] ?? 0) + 1
    }
  }

  return Result.succeed({
    width,
    height,
    bitDepth,
    colorType,
    palette,
    rawByteLength: inflated.byteLength,
    colorCounts,
    chunkTypes,
  })
}
