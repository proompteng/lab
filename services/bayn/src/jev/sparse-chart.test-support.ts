import { inflateSync } from 'node:zlib'
import { Result } from 'effect'
import { renderXenonCandidateChart } from './annotated-chart-renderer'
import { sha256 } from '../hash'

const sparseMinutes = [120, 119, 118, 95, 94, 70, 69, 40, 39, 38, 12, 11]
const bars = sparseMinutes.map((minuteBeforeWindowEnd, i) => ({
  minuteBeforeWindowEnd,
  open: 100 + i * 0.08,
  high: 100.2 + i * 0.08,
  low: 99.85 + i * 0.08,
  close: 100.1 + i * 0.08,
  volume: i === 0 ? 120_000 : 10_000,
}))
const chartInput = {
  referencePrice: bars.at(-1)!.close,
  direction: 'LONG' as const,
  stopPrice: bars.at(-1)!.close * (1 - 150 / 10_000),
  stopBps: 150,
  lookbackStartIndex: 7,
  lookbackEndIndex: 11,
  geometry: 'v60' as const,
  windowMinutes: 120,
  lookbackStartMinuteBeforeWindowEnd: 40,
  lookbackEndMinuteBeforeWindowEnd: 1,
}

export const renderSparseChart = () => Result.getOrThrow(renderXenonCandidateChart(bars, chartInput))

export const renderFocusedSparseChart = () =>
  Result.getOrThrow(renderXenonCandidateChart(bars, { ...chartInput, geometry: 'v60_focused' }))

// Shared and bundled zlib may produce distinct deflate streams for identical indexed pixels.
export const sparseChartPixelsHash = (png: Uint8Array) => {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
  let offset = 8
  const idat: Uint8Array[] = []
  const palette: Uint8Array[] = []
  while (offset + 12 <= png.byteLength) {
    const len = view.getUint32(offset, false)
    const kind = Buffer.from(png.subarray(offset + 4, offset + 8)).toString('ascii')
    if (kind === 'PLTE' || kind === 'tRNS') palette.push(png.subarray(offset + 8, offset + 8 + len))
    if (kind === 'IDAT') idat.push(png.subarray(offset + 8, offset + 8 + len))
    if (kind === 'IEND') break
    offset += 12 + len
  }
  return sha256(Buffer.concat([...palette, inflateSync(Buffer.concat(idat))]))
}
