import * as zlib from 'node:zlib'
import { deflateSync, inflateSync } from 'node:zlib'
import { Result } from 'effect'

import { sha256 } from '../hash'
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
export type AnnotatedChartSetup = 'SUPPORT_RECOVERY' | 'BASE_BREAKOUT' | 'RESISTANCE_REJECTION'

export const XENON_FAVORABLE_EXCURSION_DEFAULT_MULTIPLE = 1 as const
export const XENON_FAVORABLE_EXCURSION_MAX_MULTIPLE = 2.5 as const
export const XENON_CHART_MIN_STOP_BPS = 15 as const
export const XENON_CHART_MAX_STOP_BPS = 1_000 as const

export interface AnnotatedProposalOverlay {
  readonly setup: AnnotatedChartSetup
  readonly direction: AnnotatedChartDirection
  readonly stopPrice: number
  readonly targetPrice: number
  readonly structureStartIndex: number
  readonly structureEndIndex: number
  readonly structureLow?: number
  readonly structureHigh?: number
  readonly pivotIndex?: number
}

export interface AnnotatedXenonCandidateOverlay {
  readonly mode: 'XENON_CANDIDATE'
  readonly sessionStartIndex?: number
  readonly direction: AnnotatedChartDirection
  readonly stopPrice: number
  readonly stopBps: number
  readonly lookbackStartIndex: number
  readonly lookbackEndIndex: number
  readonly favorableExcursionPrice?: number
}

export interface AnnotatedChartOverlay {
  readonly referencePrice: number
  readonly vwapSeries?: readonly number[]
  readonly proposal?: AnnotatedProposalOverlay
  readonly xenonCandidate?: AnnotatedXenonCandidateOverlay
}

export const computeXenonBoundedExcursionPrice = (
  referencePrice: number,
  direction: AnnotatedChartDirection,
  stopBps: number,
  multiple: number = XENON_FAVORABLE_EXCURSION_DEFAULT_MULTIPLE,
): number => {
  const offset = (referencePrice * stopBps * multiple) / 10_000
  return direction === 'LONG' ? referencePrice + offset : referencePrice - offset
}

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
}

export const buildXenonCandidateChartOverlay = (input: XenonCandidateChartInput): AnnotatedChartOverlay => ({
  referencePrice: input.referencePrice,
  ...(input.vwapSeries === undefined ? {} : { vwapSeries: input.vwapSeries }),
  xenonCandidate: {
    mode: 'XENON_CANDIDATE',
    ...(input.sessionStartIndex === undefined ? {} : { sessionStartIndex: input.sessionStartIndex }),
    direction: input.direction,
    stopPrice: input.stopPrice,
    stopBps: input.stopBps,
    lookbackStartIndex: input.lookbackStartIndex,
    lookbackEndIndex: input.lookbackEndIndex,
    ...(input.favorableExcursionPrice === undefined ? {} : { favorableExcursionPrice: input.favorableExcursionPrice }),
  },
})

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
 * the resulting series in `AnnotatedChartOverlay.vwapSeries`.
 */
export const computeCausalSessionVwap = (bars: readonly VisualBar[]): readonly number[] => {
  const vwap: number[] = []
  let cumulativePv = 0
  let cumulativeVolume = 0
  let cumulativeTypical = 0
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i]
    if (bar === undefined) continue
    const typical = (bar.high + bar.low + bar.close) / 3
    cumulativeTypical += typical
    if (bar.volume > 0) {
      cumulativePv += typical * bar.volume
      cumulativeVolume += bar.volume
    }
    vwap.push(cumulativeVolume > 0 ? cumulativePv / cumulativeVolume : cumulativeTypical / (i + 1))
  }
  return vwap
}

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

export const computeAnnotatedChartProjection = (
  bars: readonly VisualBar[],
  overlay?: AnnotatedChartOverlay,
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

  const xenonCandidate = overlay?.xenonCandidate
  const xenonTarget =
    xenonCandidate !== undefined
      ? (xenonCandidate.favorableExcursionPrice ??
        computeXenonBoundedExcursionPrice(overlay!.referencePrice, xenonCandidate.direction, xenonCandidate.stopBps))
      : undefined

  if (overlay !== undefined) {
    includePrice(overlay.referencePrice)
    if (overlay.vwapSeries !== undefined) {
      for (let i = xenonCandidate?.sessionStartIndex ?? 0; i < overlay.vwapSeries.length; i++)
        includePrice(overlay.vwapSeries[i])
    }
    if (overlay.proposal !== undefined) {
      includePrice(overlay.proposal.stopPrice)
      includePrice(overlay.proposal.targetPrice)
      includePrice(overlay.proposal.structureLow)
      includePrice(overlay.proposal.structureHigh)
    }
    if (xenonCandidate !== undefined) {
      includePrice(xenonCandidate.stopPrice)
      includePrice(xenonTarget)
    }
  }

  const rawRange = rawMax - rawMin
  const pad = rawRange > 0 ? rawRange * 0.04 : Math.max(rawMax * 0.001, 1e-6)
  const minPrice = rawMin - pad
  const maxPrice = rawMax + pad
  const spanPrice = maxPrice - minPrice
  const plotHeight = PLOT.bottom - PLOT.top
  const plotWidth = PLOT.right - PLOT.left

  const priceY = (price: number): number =>
    clampY(PLOT.top + Math.round(((maxPrice - price) / spanPrice) * plotHeight), PLOT.top, PLOT.bottom)

  const timeRange = Math.max(1, first.minuteBeforeWindowEnd - last.minuteBeforeWindowEnd)
  const effectiveSlots = Math.max(timeRange, Math.max(1, bars.length - 1))
  const bodyWidth = Math.max(1, Math.min(5, Math.floor(plotWidth / effectiveSlots / 3)))

  const projectedBars: AnnotatedBarProjection[] = []
  for (let index = 0; index < bars.length; index++) {
    const bar = bars[index]
    if (bar === undefined) continue
    const x =
      bars.length === 1
        ? PLOT.left + Math.round(plotWidth / 2)
        : PLOT.left + Math.round(((first.minuteBeforeWindowEnd - bar.minuteBeforeWindowEnd) / timeRange) * plotWidth)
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
    plot: PLOT,
    volumePlot: VOLUME_PLOT,
    bodyWidth,
    minPrice,
    maxPrice,
    priceY,
    bars: projectedBars,
    referencePriceY: overlay !== undefined ? priceY(overlay.referencePrice) : null,
    stopPriceY:
      overlay?.proposal !== undefined
        ? priceY(overlay.proposal.stopPrice)
        : xenonCandidate !== undefined
          ? priceY(xenonCandidate.stopPrice)
          : null,
    targetPriceY:
      overlay?.proposal !== undefined
        ? priceY(overlay.proposal.targetPrice)
        : xenonTarget !== undefined
          ? priceY(xenonTarget)
          : null,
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

  const drawDiamond = (
    cx: number,
    cy: number,
    radius: number,
    color: PaletteIndexValue,
    outline?: PaletteIndexValue,
  ) => {
    for (let dy = -radius; dy <= radius; dy++) {
      const span = radius - Math.abs(dy)
      fillRect(cx - span, cy + dy, cx + span, cy + dy, color)
      if (outline !== undefined) {
        setPixel(cx - span, cy + dy, outline)
        setPixel(cx + span, cy + dy, outline)
      }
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
  overlay?: AnnotatedChartOverlay,
): Buffer => {
  const canvas = createIndexedCanvas()
  const { bodyWidth, priceY } = projection

  // 1. Subtle 25%/50%/75% horizontal plot reference lines
  const plotHeight = PLOT.bottom - PLOT.top
  for (const frac of [0.25, 0.5, 0.75]) {
    const gy = PLOT.top + Math.round(plotHeight * frac)
    canvas.drawHorizontalDashed(PLOT.left, PLOT.right, gy, 1, 2, 4, PaletteIndex.GridLight)
  }

  // 2. Shaded structure / causal lookback span background (behind candles for maximum readability)
  const proposal = overlay?.proposal
  const xenonCandidate = overlay?.xenonCandidate
  if (proposal !== undefined) {
    const startBar = projection.bars[proposal.structureStartIndex]
    const endBar = projection.bars[proposal.structureEndIndex]
    if (startBar !== undefined && endBar !== undefined) {
      const spanLeft = Math.max(PLOT.left, Math.min(startBar.x, endBar.x) - bodyWidth - 2)
      const spanRight = Math.min(PLOT.right, Math.max(startBar.x, endBar.x) + bodyWidth + 2)
      canvas.fillRect(spanLeft, PLOT.top, spanRight, PLOT.bottom, PaletteIndex.StructFill)
      canvas.fillRect(spanLeft, PLOT.top, spanLeft, PLOT.bottom, PaletteIndex.StructEdge)
      canvas.fillRect(spanRight, PLOT.top, spanRight, PLOT.bottom, PaletteIndex.StructEdge)

      if (proposal.setup === 'BASE_BREAKOUT') {
        const lowVal = proposal.structureLow
        const highVal = proposal.structureHigh
        if (lowVal !== undefined && highVal !== undefined) {
          const lowY = priceY(lowVal)
          const highY = priceY(highVal)
          canvas.fillRect(spanLeft, highY, spanRight, Math.min(PLOT.bottom, highY + 1), PaletteIndex.StructEdge)
          canvas.fillRect(spanLeft, Math.max(PLOT.top, lowY - 1), spanRight, lowY, PaletteIndex.StructEdge)
        }
      }
    }
  } else if (xenonCandidate !== undefined) {
    const startBar = projection.bars[xenonCandidate.lookbackStartIndex]
    const endBar = projection.bars[xenonCandidate.lookbackEndIndex]
    if (startBar !== undefined && endBar !== undefined) {
      const spanLeft = Math.max(PLOT.left, Math.min(startBar.x, endBar.x) - bodyWidth - 2)
      const spanRight = Math.min(PLOT.right, Math.max(startBar.x, endBar.x) + bodyWidth + 2)
      canvas.fillRect(spanLeft, PLOT.top, spanRight, PLOT.bottom, PaletteIndex.StructFill)
      canvas.fillRect(spanLeft, PLOT.top, spanLeft, PLOT.bottom, PaletteIndex.StructEdge)
      canvas.fillRect(spanRight, PLOT.top, spanRight, PLOT.bottom, PaletteIndex.StructEdge)
    }
  }

  // 3. Intraday causal VWAP polyline (2px solid amber)
  const sessionStart = xenonCandidate?.sessionStartIndex ?? 0
  if (sessionStart > 0) {
    const x = Math.round((projection.bars[sessionStart - 1]!.x + projection.bars[sessionStart]!.x) / 2)
    canvas.fillRect(x - 1, PLOT.top, x, VOLUME_PLOT.bottom, PaletteIndex.Divider)
  }
  const vwapSeries = overlay?.vwapSeries?.slice(sessionStart) ?? computeCausalSessionVwap(bars.slice(sessionStart))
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

  // 8. Pivot marker & directional arrow/cue
  if (proposal !== undefined) {
    const pivotIdx = proposal.pivotIndex ?? proposal.structureEndIndex
    const pivotBar = projection.bars[pivotIdx]
    if (pivotBar !== undefined) {
      if (proposal.setup === 'SUPPORT_RECOVERY') {
        const markerY = clampY(pivotBar.lowY + 6, PLOT.top + 4, PLOT.bottom - 4)
        canvas.drawDiamond(pivotBar.x, markerY, 4, PaletteIndex.PivotRing, PaletteIndex.AccentDark)
      } else if (proposal.setup === 'RESISTANCE_REJECTION') {
        const markerY = clampY(pivotBar.highY - 6, PLOT.top + 4, PLOT.bottom - 4)
        canvas.drawDiamond(pivotBar.x, markerY, 4, PaletteIndex.PivotRing, PaletteIndex.AccentDark)
      } else {
        const startBar = projection.bars[proposal.structureStartIndex]
        const endBar = projection.bars[proposal.structureEndIndex]
        if (startBar !== undefined && endBar !== undefined) {
          const topY = proposal.structureHigh !== undefined ? priceY(proposal.structureHigh) : pivotBar.highY
          canvas.drawDiamond(startBar.x, clampY(topY - 4, PLOT.top + 3, PLOT.bottom - 3), 3, PaletteIndex.PivotRing)
          canvas.drawDiamond(endBar.x, clampY(topY - 4, PLOT.top + 3, PLOT.bottom - 3), 3, PaletteIndex.PivotRing)
        }
      }
    }

    if (projection.referencePriceY !== null && projection.targetPriceY !== null) {
      const arrowColor = proposal.direction === 'LONG' ? PaletteIndex.LongArrow : PaletteIndex.ShortArrow
      canvas.drawDirectionalArrow(
        ARROW_CENTER_X,
        projection.referencePriceY,
        projection.targetPriceY,
        proposal.direction,
        arrowColor,
      )
    }
  } else if (xenonCandidate !== undefined && projection.referencePriceY !== null && projection.targetPriceY !== null) {
    const arrowColor = xenonCandidate.direction === 'LONG' ? PaletteIndex.LongArrow : PaletteIndex.ShortArrow
    canvas.drawDirectionalArrow(
      ARROW_CENTER_X,
      projection.referencePriceY,
      projection.targetPriceY,
      xenonCandidate.direction,
      arrowColor,
    )
  }

  const compressed = deflateSync(canvas.raw, { level: 6 })
  return Buffer.concat([PNG_SIGNATURE, IHDR_CHUNK, PLTE_CHUNK, pngChunk('IDAT', compressed), IEND_CHUNK])
}

/**
 * Pure deterministic 4-bit indexed PNG renderer (colorType 3, 16-color PLTE, 640x384).
 */
export const renderAnnotatedChartPng = (bars: readonly VisualBar[], overlay?: AnnotatedChartOverlay): Buffer => {
  const projection = computeAnnotatedChartProjection(bars, overlay)
  return renderProjectedPng(bars, projection, overlay)
}

const isPositiveFinite = (value: number): boolean => Number.isFinite(value) && value > 0

export const renderAnnotatedChart = (
  bars: readonly VisualBar[],
  overlay?: AnnotatedChartOverlay,
): Result.Result<RenderedAnnotatedChart, JevContractError> => {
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
  if (overlay !== undefined) {
    if (!isPositiveFinite(overlay.referencePrice)) {
      return Result.fail(new JevContractError({ message: 'Annotated chart referencePrice must be positive finite' }))
    }
    if (overlay.vwapSeries !== undefined) {
      if (overlay.vwapSeries.length !== bars.length) {
        return Result.fail(
          new JevContractError({ message: 'Annotated chart vwapSeries length must match bars length' }),
        )
      }
      for (let i = 0; i < overlay.vwapSeries.length; i++) {
        const val = overlay.vwapSeries[i]
        if (val === undefined || !isPositiveFinite(val)) {
          return Result.fail(
            new JevContractError({ message: 'Annotated chart vwapSeries entries must be positive finite' }),
          )
        }
      }
    }
    if (overlay.proposal !== undefined && overlay.xenonCandidate !== undefined) {
      return Result.fail(
        new JevContractError({ message: 'Annotated chart cannot combine proposal and xenonCandidate overlays' }),
      )
    }
    if (overlay.proposal !== undefined) {
      const p = overlay.proposal
      if (
        !isPositiveFinite(p.stopPrice) ||
        !isPositiveFinite(p.targetPrice) ||
        !Number.isInteger(p.structureStartIndex) ||
        !Number.isInteger(p.structureEndIndex) ||
        p.structureStartIndex < 0 ||
        p.structureEndIndex < p.structureStartIndex ||
        p.structureEndIndex >= bars.length ||
        (p.pivotIndex !== undefined &&
          (!Number.isInteger(p.pivotIndex) || p.pivotIndex < 0 || p.pivotIndex >= bars.length))
      ) {
        return Result.fail(new JevContractError({ message: 'Annotated chart proposal overlay is invalid' }))
      }
      if (p.direction === 'LONG' && !(p.stopPrice < overlay.referencePrice && overlay.referencePrice < p.targetPrice)) {
        return Result.fail(new JevContractError({ message: 'LONG annotated chart requires stop < reference < target' }))
      }
      if (
        p.direction === 'SHORT' &&
        !(p.targetPrice < overlay.referencePrice && overlay.referencePrice < p.stopPrice)
      ) {
        return Result.fail(
          new JevContractError({ message: 'SHORT annotated chart requires target < reference < stop' }),
        )
      }
    }
    if (overlay.xenonCandidate !== undefined) {
      const xc = overlay.xenonCandidate
      if (
        xc.mode !== 'XENON_CANDIDATE' ||
        !isPositiveFinite(xc.stopPrice) ||
        !Number.isFinite(xc.stopBps) ||
        xc.stopBps < XENON_CHART_MIN_STOP_BPS ||
        xc.stopBps > XENON_CHART_MAX_STOP_BPS ||
        !Number.isInteger(xc.lookbackStartIndex) ||
        !Number.isInteger(xc.lookbackEndIndex) ||
        (xc.sessionStartIndex !== undefined && (!Number.isInteger(xc.sessionStartIndex) || xc.sessionStartIndex < 0)) ||
        xc.lookbackStartIndex < (xc.sessionStartIndex ?? 0) ||
        xc.lookbackEndIndex < xc.lookbackStartIndex ||
        xc.lookbackEndIndex >= bars.length
      ) {
        return Result.fail(new JevContractError({ message: 'Annotated chart XENON_CANDIDATE overlay is invalid' }))
      }
      const favorableExcursionPrice =
        xc.favorableExcursionPrice ??
        computeXenonBoundedExcursionPrice(overlay.referencePrice, xc.direction, xc.stopBps)
      if (!isPositiveFinite(favorableExcursionPrice)) {
        return Result.fail(
          new JevContractError({ message: 'XENON_CANDIDATE favorableExcursionPrice must be positive finite' }),
        )
      }
      if (
        xc.direction === 'LONG' &&
        !(xc.stopPrice < overlay.referencePrice && overlay.referencePrice < favorableExcursionPrice)
      ) {
        return Result.fail(
          new JevContractError({ message: 'LONG XENON_CANDIDATE chart requires stop < reference < excursion' }),
        )
      }
      if (
        xc.direction === 'SHORT' &&
        !(favorableExcursionPrice < overlay.referencePrice && overlay.referencePrice < xc.stopPrice)
      ) {
        return Result.fail(
          new JevContractError({ message: 'SHORT XENON_CANDIDATE chart requires excursion < reference < stop' }),
        )
      }
      const maxExcursionFraction = (xc.stopBps * XENON_FAVORABLE_EXCURSION_MAX_MULTIPLE) / 10_000 + 1e-9
      const actualExcursionFraction =
        Math.abs(favorableExcursionPrice - overlay.referencePrice) / overlay.referencePrice
      if (actualExcursionFraction > maxExcursionFraction) {
        return Result.fail(
          new JevContractError({
            message:
              'XENON_CANDIDATE favorableExcursionPrice exceeds bounded excursion limit (never pass 15% safety TP ceiling)',
          }),
        )
      }
    }
  }

  const projection = computeAnnotatedChartProjection(bars, overlay)
  const png = renderProjectedPng(bars, projection, overlay)
  return Result.succeed({
    png,
    pngHash: sha256(png),
    byteLength: png.byteLength,
    width: ANNOTATED_CHART_WIDTH,
    height: ANNOTATED_CHART_HEIGHT,
    bitDepth: ANNOTATED_CHART_BIT_DEPTH,
    colorType: ANNOTATED_CHART_COLOR_TYPE,
    paletteSize: 16,
    projection,
    dataBase64: png.toString('base64'),
  })
}

export const renderXenonCandidateChart = (
  bars: readonly VisualBar[],
  input: XenonCandidateChartInput,
): Result.Result<RenderedAnnotatedChart, JevContractError> =>
  renderAnnotatedChart(bars, buildXenonCandidateChartOverlay(input))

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
    inflated = inflateSync(Buffer.concat(idatChunks))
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
