import * as zlib from 'node:zlib'
import { constants, deflate, deflateSync } from 'node:zlib'
import { Effect, Result, Schema } from 'effect'

import { sha256 } from '../hash'
import { isFrozenEvidence } from '../immutable-evidence'
import { SymbolSchema, UtcInstantSchema, strictParseOptions } from '../schemas'
import { JevContractError } from './contract'
import { candleProjection } from './chart-projection'
import { ChartImageCache } from './chart-image-cache'

const Bar = Schema.Struct({
  minuteBeforeWindowEnd: Schema.Finite,
  open: Schema.Finite,
  high: Schema.Finite,
  low: Schema.Finite,
  close: Schema.Finite,
  volume: Schema.Finite,
})
export type VisualBar = typeof Bar.Type
export const ChartSourceSchema = Schema.Struct({
  symbol: SymbolSchema,
  windowEndAt: UtcInstantSchema,
  bars: Schema.Array(Bar).check(Schema.isMinLength(1), Schema.isMaxLength(120)),
})
const decodeSource = Schema.decodeUnknownResult(ChartSourceSchema, strictParseOptions)
const canonicalSourceKeys = [...Object.keys(ChartSourceSchema.fields), ...Object.keys(Bar.fields)].sort()
const invalid = (message: string) => Result.fail(new JevContractError({ message }))

export const decodeChartSource = (input: unknown) =>
  Result.gen(function* () {
    const source = yield* decodeSource(input).pipe(
      Result.mapError(() => new JevContractError({ message: 'Chart source requires identified completed OHLCV bars' })),
    )
    const { bars } = source
    let previousMinute = Number.POSITIVE_INFINITY
    for (const bar of bars) {
      if (
        !Number.isInteger(bar.minuteBeforeWindowEnd) ||
        bar.minuteBeforeWindowEnd < 1 ||
        bar.minuteBeforeWindowEnd > 120 ||
        bar.minuteBeforeWindowEnd >= previousMinute ||
        bar.open <= 0 ||
        bar.close <= 0 ||
        bar.low <= 0 ||
        bar.high < Math.max(bar.open, bar.close, bar.low) ||
        bar.low > Math.min(bar.open, bar.close) ||
        bar.volume < 0
      )
        return yield* invalid('Chart source contains malformed, unordered or impossible completed bars')
      previousMinute = bar.minuteBeforeWindowEnd
    }
    if (Date.parse(source.windowEndAt) % 60_000 !== 0)
      return yield* invalid('Chart source requires a completed minute boundary')
    return source
  })

const nativeCrc32 =
  'crc32' in zlib && typeof zlib.crc32 === 'function'
    ? (zlib.crc32 as (data: Uint8Array, value?: number) => number)
    : undefined
const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let crc = index
  for (let shift = 0; shift < 8; shift++) crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1
  return crc >>> 0
})
const computeCrc32 = (data: Uint8Array): number => {
  if (nativeCrc32 !== undefined) return nativeCrc32(data) >>> 0
  let crc = 0xffffffff
  for (let i = 0; i < data.length; i++) crc = (crcTable[(crc ^ (data[i] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}
const pngChunk = (kind: string, payload: Buffer): Buffer => {
  const chunk = Buffer.allocUnsafe(12 + payload.length)
  chunk.writeUInt32BE(payload.length, 0)
  chunk.write(kind, 4, 4, 'ascii')
  payload.copy(chunk, 8)
  chunk.writeUInt32BE(computeCrc32(chunk.subarray(4, 8 + payload.length)), 8 + payload.length)
  return chunk
}

const CHART_WIDTH = 640
const CHART_HEIGHT = 384
const CHART_STRIDE = CHART_WIDTH * 4 + 1
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const IHDR_CHUNK = (() => {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(CHART_WIDTH, 0)
  header.writeUInt32BE(CHART_HEIGHT, 4)
  header[8] = 8
  header[9] = 6
  return pngChunk('IHDR', header)
})()
const IEND_CHUNK = pngChunk('IEND', Buffer.alloc(0))
const BLANK_RGBA_SCANLINES = (() => {
  const raw = Buffer.alloc(CHART_STRIDE * CHART_HEIGHT, 255)
  for (let y = 0; y < CHART_HEIGHT; y++) raw[y * CHART_STRIDE] = 0
  return raw
})()
const INTRADAY_DEFLATE_OPTIONS = { level: 6, strategy: constants.Z_RLE } as const
const DEFAULT_DEFLATE_OPTIONS = { level: 6 } as const

const digits = [
  '111101101101111',
  '010110010010111',
  '111001111100111',
  '111001111001111',
  '101101111001001',
  '111100111001111',
  '111100111101111',
  '111001001001001',
  '111101111101111',
  '111101111001111',
]

enum ChartFormat {
  Relative = 'RELATIVE',
  RetainedWholeUnit = 'RETAINED_WHOLE_UNIT',
  Intraday = 'PNG_UP_RLE_V1',
}

const renderCandlesScanlines = (bars: readonly VisualBar[], format: ChartFormat): Buffer => {
  const minimumVolume = format === ChartFormat.RetainedWholeUnit ? 1 : 0
  const first = bars[0]
  const last = bars.at(-1)
  if (first === undefined || last === undefined) throw new RangeError('Cannot render empty OHLCV')
  const projection = candleProjection(bars)
  const { width, height, bodyWidth } = projection
  const stride = width * 4 + 1
  // Draw directly into a copy of the pre-initialized unfiltered PNG scanlines.
  const raw =
    width === CHART_WIDTH && height === CHART_HEIGHT
      ? Buffer.from(BLANK_RGBA_SCANLINES)
      : (() => {
          const buffer = Buffer.alloc(stride * height, 255)
          for (let y = 0; y < height; y++) buffer[y * stride] = 0
          return buffer
        })()
  const pixel = (x: number, y: number, color: readonly [number, number, number]) => {
    if (x < 0 || x >= width || y < 0 || y >= height) return
    const i = y * stride + x * 4 + 1
    raw[i] = color[0]
    raw[i + 1] = color[1]
    raw[i + 2] = color[2]
  }
  const vertical = (x: number, top: number, bottom: number, color: readonly [number, number, number]) => {
    if (x < 0 || x >= width) return
    const lastY = Math.min(height - 1, bottom)
    const c0 = color[0]
    const c1 = color[1]
    const c2 = color[2]
    for (let y = Math.max(0, top), i = y * stride + x * 4 + 1; y <= lastY; y++, i += stride) {
      raw[i] = c0
      raw[i + 1] = c1
      raw[i + 2] = c2
    }
  }
  const number = (value: number, x: number, y: number, color: readonly [number, number, number]) => {
    const text = String(value)
    for (let index = 0; index < text.length; index++) {
      const glyph = digits[Number(text[index])]
      if (glyph === undefined) continue
      for (let row = 0; row < 5; row++)
        for (let column = 0; column < 3; column++) {
          if (glyph[row * 3 + column] !== '1') continue
          for (let dx = 0; dx < 2; dx++)
            for (let dy = 0; dy < 2; dy++) pixel(x + index * 8 + column * 2 + dx, y + row * 2 + dy, color)
        }
    }
  }
  const yFor = projection.priceY
  let volumeMax = minimumVolume
  for (let i = 0; i < bars.length; i++) {
    const vol = bars[i]?.volume ?? 0
    if (vol > volumeMax) volumeMax = vol
  }
  if (volumeMax === 0) volumeMax = 1
  const ink: readonly [number, number, number] = [83, 94, 103]
  const up: readonly [number, number, number] = [22, 136, 109]
  const down: readonly [number, number, number] = [190, 64, 69]
  const labelEvery = Math.max(1, Math.ceil(bars.length / 20))
  for (let x = 8; x < width - 8; x++) pixel(x, 273, ink)
  const projectedBars = projection.bars
  for (let index = 0; index < projectedBars.length; index++) {
    const projected = projectedBars[index]
    if (projected === undefined) continue
    const { source: bar, x } = projected
    const color = bar.close >= bar.open ? up : down
    vertical(x, yFor(bar.high), yFor(bar.low), ink)
    const top = projected.bodyTop
    const bottom = projected.bodyBottom
    const volumeTop = 349 - Math.round((bar.volume / volumeMax) * 67)
    for (let column = x - bodyWidth; column <= x + bodyWidth; column++) {
      vertical(column, top, bottom, color)
      vertical(column, volumeTop, 349, color)
    }
    if (index % labelEvery === 0 || index === projectedBars.length - 1)
      number(bar.minuteBeforeWindowEnd, Math.max(0, x - String(bar.minuteBeforeWindowEnd).length * 4), 365, ink)
  }
  // Only the intraday protocol uses PNG Up. Walk backwards so the preceding
  // row is unfiltered when we subtract it. Keep legacy receipt bytes intact.
  if (format === ChartFormat.Intraday) {
    for (let row = height - 1; row >= 0; row--) {
      const start = row * stride
      raw[start] = 2
      if (row > 0) for (let i = start + 1; i < start + stride; i++) raw[i] = (raw[i] ?? 0) - (raw[i - stride] ?? 0)
    }
  }
  return raw
}

const packCandlesPng = (compressed: Buffer): Buffer =>
  Buffer.concat([PNG_SIGNATURE, IHDR_CHUNK, pngChunk('IDAT', compressed), IEND_CHUNK])

const deflateOptionsFor = (format: ChartFormat) =>
  format === ChartFormat.Intraday ? INTRADAY_DEFLATE_OPTIONS : DEFAULT_DEFLATE_OPTIONS

const renderCandlesPng = (bars: readonly VisualBar[], format: ChartFormat): Buffer =>
  packCandlesPng(deflateSync(renderCandlesScanlines(bars, format), deflateOptionsFor(format)))

export const renderNativeCandlesPng = (bars: readonly VisualBar[]): Buffer =>
  renderCandlesPng(bars, ChartFormat.Relative)

const deflateAsync = (raw: Buffer, format: ChartFormat): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    deflate(raw, deflateOptionsFor(format), (error, buffer) => {
      if (error !== null) reject(error)
      else resolve(buffer)
    })
  })

const chartImages = new ChartImageCache(1024, 16 * 1024 * 1024)
const chartImage = (barsHash: string, bars: readonly VisualBar[], format: ChartFormat) => {
  const key = `${format}:${barsHash}`
  const existing = chartImages.get(key)
  if (existing !== undefined) return existing
  const png = renderCandlesPng(bars, format)
  const rendered = { pngHash: sha256(png), image: `data:image/png;base64,${png.toString('base64')}` }
  chartImages.set(key, rendered)
  return rendered
}

interface IdentifiedVisualBar extends VisualBar {
  readonly id: string
  readonly timestamp: string
  readonly chartLabel: string
}

interface FrozenChartMetadata {
  readonly source: typeof ChartSourceSchema.Type
  readonly barsHash: string
  readonly identifiedBars: readonly IdentifiedVisualBar[]
}

// Pure read-time memoization cache keyed by already-frozen ChartSource inputs (cannot attach own properties post-freeze).
const frozenChartMetadata = new WeakMap<object, FrozenChartMetadata>()

const resolveChartMetadata = (input: unknown): Result.Result<FrozenChartMetadata, JevContractError> => {
  if (typeof input === 'object' && input !== null && isFrozenEvidence(input)) {
    const cached = frozenChartMetadata.get(input)
    if (cached !== undefined) return Result.succeed(cached)
  }
  return decodeChartSource(input).pipe(
    Result.flatMap((source) =>
      Result.gen(function* () {
        const { bars, windowEndAt } = source
        // Strict decoding builds plain records with ASCII strings and finite numbers.
        // Sorting the schema keys gives the same bytes as canonical JSON v1.
        const barsHash = yield* Result.try({
          try: () => sha256(JSON.stringify(source, canonicalSourceKeys)),
          catch: (cause) => new JevContractError({ message: 'Chart source cannot be hashed', cause }),
        })
        const windowEndMs = Date.parse(windowEndAt)
        const identifiedBars = bars.map((bar) => {
          const timestamp = new Date(windowEndMs - bar.minuteBeforeWindowEnd * 60_000).toISOString()
          return { ...bar, id: `bar_${timestamp}`, timestamp, chartLabel: String(bar.minuteBeforeWindowEnd) }
        })
        const metadata: FrozenChartMetadata = { source, barsHash, identifiedBars }
        if (typeof input === 'object' && input !== null && isFrozenEvidence(input)) {
          frozenChartMetadata.set(input, metadata)
        }
        return metadata
      }),
    ),
  )
}

/**
 * Concurrently renders and caches PNG chart images for a batch of valid sources using
 * libuv's async zlib threadpool. Output bytes are bit-for-bit identical to `deflateSync`.
 * Malformed entries are ignored so callers continue to enforce fail-closed validation.
 */
export const prewarmNativeChartEvidenceBatch = (sources: readonly unknown[]): Effect.Effect<void> => {
  const uniqueMissing = new Map<string, readonly VisualBar[]>()
  for (const input of sources) {
    const meta = resolveChartMetadata(input)
    if (Result.isFailure(meta)) continue
    const key = `${ChartFormat.Relative}:${meta.success.barsHash}`
    if (chartImages.get(key) !== undefined || uniqueMissing.has(key)) continue
    uniqueMissing.set(key, meta.success.source.bars)
  }
  if (uniqueMissing.size === 0) return Effect.void
  const pending = [...uniqueMissing.entries()]
  return Effect.tryPromise({
    try: () =>
      Promise.all(
        pending.map(async ([key, bars]) => {
          const raw = renderCandlesScanlines(bars, ChartFormat.Relative)
          const compressed = await deflateAsync(raw, ChartFormat.Relative)
          const png = packCandlesPng(compressed)
          chartImages.set(key, { pngHash: sha256(png), image: `data:image/png;base64,${png.toString('base64')}` })
        }),
      ).then(() => undefined),
    catch: () => undefined,
  }).pipe(Effect.ignore)
}

const makeChartEvidence = (input: unknown, format: ChartFormat) =>
  resolveChartMetadata(input).pipe(
    Result.map((meta) => ({
      symbol: meta.source.symbol,
      windowEndAt: meta.source.windowEndAt,
      bars: meta.identifiedBars.map((bar) => ({ ...bar })),
      barCount: meta.source.bars.length,
      barsHash: meta.barsHash,
      ...chartImage(meta.barsHash, meta.source.bars, format),
      provenance: 'DERIVED_FROM_SAME_NATIVE_OHLCV' as const,
    })),
  )

export const makeIntradayChartEvidence = (input: unknown) => makeChartEvidence(input, ChartFormat.Intraday)
export const makeNativeChartEvidence = (input: unknown) => makeChartEvidence(input, ChartFormat.Relative)

// Financial readers must reproduce the exact image used by retained v1 input receipts.
export const makeRetainedChartEvidenceV1 = (input: unknown) => makeChartEvidence(input, ChartFormat.RetainedWholeUnit)

export type NativeChartEvidence = Result.Result.Success<ReturnType<typeof makeNativeChartEvidence>>
