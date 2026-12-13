import { constants, deflateSync } from 'node:zlib'
import { Result, Schema } from 'effect'

import { sha256 } from '../hash'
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

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let crc = index
  for (let shift = 0; shift < 8; shift++) crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1
  return crc >>> 0
})
const pngChunk = (kind: string, payload: Buffer): Buffer => {
  const data = Buffer.concat([Buffer.from(kind, 'ascii'), payload])
  let crc = 0xffffffff
  for (const byte of data) crc = (crcTable[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8)
  const length = Buffer.alloc(4)
  const check = Buffer.alloc(4)
  length.writeUInt32BE(payload.length)
  check.writeUInt32BE((crc ^ 0xffffffff) >>> 0)
  return Buffer.concat([length, data, check])
}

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

const renderCandlesPng = (bars: readonly VisualBar[], format: ChartFormat): Buffer => {
  const minimumVolume = format === ChartFormat.RetainedWholeUnit ? 1 : 0
  const first = bars[0]
  const last = bars.at(-1)
  if (first === undefined || last === undefined) throw new RangeError('Cannot render empty OHLCV')
  const projection = candleProjection(bars)
  const { width, height, bodyWidth } = projection
  const stride = width * 4 + 1
  // Draw directly into the unfiltered PNG scanlines, with one filter byte per row.
  const raw = Buffer.alloc(stride * height, 255)
  for (let y = 0; y < height; y++) raw[y * stride] = 0
  const pixel = (x: number, y: number, color: readonly [number, number, number]) => {
    if (x < 0 || x >= width || y < 0 || y >= height) return
    const i = y * stride + x * 4 + 1
    raw[i] = color[0]
    raw[i + 1] = color[1]
    raw[i + 2] = color[2]
  }
  const vertical = (x: number, top: number, bottom: number, color: readonly [number, number, number]) => {
    if (x < 0 || x >= width) return
    const last = Math.min(height - 1, bottom)
    for (let y = Math.max(0, top), i = y * stride + x * 4 + 1; y <= last; y++, i += stride) {
      raw[i] = color[0]
      raw[i + 1] = color[1]
      raw[i + 2] = color[2]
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
  const volumeMax = Math.max(minimumVolume, ...bars.map((bar) => bar.volume)) || 1
  const ink: readonly [number, number, number] = [83, 94, 103]
  const up: readonly [number, number, number] = [22, 136, 109]
  const down: readonly [number, number, number] = [190, 64, 69]
  const labelEvery = Math.max(1, Math.ceil(bars.length / 20))
  for (let x = 8; x < width - 8; x++) pixel(x, 273, ink)
  for (const [index, projected] of projection.bars.entries()) {
    const { source: bar, x } = projected
    const color = bar.close >= bar.open ? up : down
    vertical(x, yFor(bar.high), yFor(bar.low), ink)
    const top = projected.bodyTop
    const bottom = projected.bodyBottom
    for (let column = x - bodyWidth; column <= x + bodyWidth; column++) {
      vertical(column, top, bottom, color)
      vertical(column, 349 - Math.round((bar.volume / volumeMax) * 67), 349, color)
    }
    if (index % labelEvery === 0 || index === bars.length - 1)
      number(bar.minuteBeforeWindowEnd, Math.max(0, x - String(bar.minuteBeforeWindowEnd).length * 4), 365, ink)
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  // Only the intraday protocol uses PNG Up. Walk backwards so the preceding
  // row is unfiltered when we subtract it. Keep legacy receipt bytes intact.
  if (format === ChartFormat.Intraday) {
    for (let row = height - 1; row >= 0; row--) {
      const start = row * stride
      raw[start] = 2
      if (row > 0) for (let i = start + 1; i < start + stride; i++) raw[i] = (raw[i] ?? 0) - (raw[i - stride] ?? 0)
    }
  }
  const compressed =
    format === ChartFormat.Intraday
      ? deflateSync(raw, { level: 6, strategy: constants.Z_RLE })
      : deflateSync(raw, { level: 6 })
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

export const renderNativeCandlesPng = (bars: readonly VisualBar[]): Buffer =>
  renderCandlesPng(bars, ChartFormat.Relative)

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

const makeChartEvidence = (input: unknown, format: ChartFormat) =>
  decodeChartSource(input).pipe(
    Result.flatMap((source) =>
      Result.gen(function* () {
        const { symbol, bars, windowEndAt } = source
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
        return {
          symbol,
          windowEndAt,
          bars: identifiedBars,
          barCount: bars.length,
          barsHash,
          ...chartImage(barsHash, bars, format),
          provenance: 'DERIVED_FROM_SAME_NATIVE_OHLCV' as const,
        }
      }),
    ),
  )

export const makeIntradayChartEvidence = (input: unknown) => makeChartEvidence(input, ChartFormat.Intraday)
export const makeNativeChartEvidence = (input: unknown) => makeChartEvidence(input, ChartFormat.Relative)

// Financial readers must reproduce the exact image used by retained v1 input receipts.
export const makeRetainedChartEvidenceV1 = (input: unknown) => makeChartEvidence(input, ChartFormat.RetainedWholeUnit)

export type NativeChartEvidence = Result.Result.Success<ReturnType<typeof makeNativeChartEvidence>>
