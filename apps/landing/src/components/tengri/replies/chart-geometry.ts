import type { Widget } from './schema'
export type Chart = Widget<'chart'>
export type Box = { x: number; y: number; w: number; h: number }

export const colors = [
  '#95baff',
  '#c0a1ff',
  '#60d4ba',
  '#f8af76',
  '#ec90b4',
  '#e1d26e',
  '#8ed6ed',
  '#9b9df6',
  '#aad885',
  '#ef9387',
]
export function color(index: number) {
  return colors[index % colors.length]
}

// Expand a constant range and use powers of ten to keep tick labels readable.
export function axis(values: number[], zero: boolean, count = 5) {
  let low = Math.min(...values),
    high = Math.max(...values)
  if (zero) {
    low = Math.min(0, low)
    high = Math.max(0, high)
  }
  if (low === high) {
    const pad = Math.abs(low) * 0.1 || 1
    if (low !== 0 || !zero) low -= pad
    high += pad
  }
  const rough = (high - low) / count
  const unit = 10 ** Math.floor(Math.log10(rough))
  const step = ([1, 2, 2.5, 5, 10].find((n) => n * unit >= rough) ?? 10) * unit
  const a = Math.floor(low / step),
    b = Math.ceil(high / step)
  const min = a * step,
    max = b * step
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a || b - a > count + 3 || Math.abs(a) > 1e14) {
    return { ticks: [low, high], fraction: (v: number) => (v - low) / (high - low) }
  }
  const ticks = Array.from({ length: b - a + 1 }, (_, i) => Number(((a + i) * step).toPrecision(15)))
  return { ticks, fraction: (v: number) => (v - min) / (max - min) }
}

export function label(value: number) {
  const abs = Math.abs(value)
  if (abs > 0 && (abs < 0.001 || abs >= 1e12)) return value.toExponential(1)
  const divisor = abs >= 1e9 ? 1e9 : abs >= 1e6 ? 1e6 : abs >= 1000 ? 1000 : 1
  return (
    String(Number((value / divisor).toPrecision(4))) +
    ({ 1: '', 1000: 'k', 1000000: 'M', 1000000000: 'B' }[divisor] ?? '')
  )
}

export function treemap(data: number[], box: Box) {
  const output: Array<Box & { index: number }> = []
  function layout(cells: { value: number; index: number }[], b: Box) {
    if (!cells.length) return
    if (cells.length === 1) {
      output.push({ ...b, index: cells[0].index })
      return
    }
    const total = cells.reduce((s, v) => s + v.value, 0)
    let split = 1,
      first = cells[0].value
    while (split < cells.length - 1 && first + cells[split].value / 2 < total / 2) first += cells[split++].value
    const fraction = first / total
    const left = { ...b },
      right = { ...b }
    if (b.w >= b.h) {
      left.w *= fraction
      right.x += left.w
      right.w -= left.w
    } else {
      left.h *= fraction
      right.y += left.h
      right.h -= left.h
    }
    layout(cells.slice(0, split), left)
    layout(cells.slice(split), right)
  }
  layout(
    data
      .map((value, index) => ({ value, index }))
      .filter((v) => v.value > 0)
      .sort((a, b) => b.value - a.value),
    box,
  )
  return output
}

export const polar = (cx: number, cy: number, r: number, ratio: number) => {
  const angle = (ratio - 0.25) * 2 * Math.PI
  return { x: cx + Math.cos(angle) * r, y: cy + Math.sin(angle) * r }
}

export function formatValue(v: number, chart: Pick<Chart, 'prefix' | 'unit'>) {
  return (chart.prefix ?? '') + v.toLocaleString('en-US', { maximumSignificantDigits: 7 }) + (chart.unit ?? '')
}
