import type { VisualBar } from './chart-evidence'

export const candleProjection = <B extends VisualBar>(bars: readonly B[]) => {
  const first = bars[0]
  const last = bars.at(-1)
  if (first === undefined || last === undefined) throw new RangeError('Cannot project an empty chart')
  let minimum = Number.POSITIVE_INFINITY
  let maximum = Number.NEGATIVE_INFINITY
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i]
    if (bar === undefined) continue
    if (bar.low < minimum) minimum = bar.low
    if (bar.high > maximum) maximum = bar.high
  }
  const range = maximum - minimum || maximum * 0.001
  const timeRange = first.minuteBeforeWindowEnd - last.minuteBeforeWindowEnd || 1
  const priceY = (price: number) => 16 + Math.round(((maximum - price) / range) * 236)
  const firstMinute = first.minuteBeforeWindowEnd
  const projected: {
    readonly source: B
    readonly x: number
    readonly low: number
    readonly high: number
    readonly bodyTop: number
    readonly bodyBottom: number
  }[] = []
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i]!
    const openY = priceY(bar.open)
    const closeY = priceY(bar.close)
    projected.push({
      source: bar,
      x: 12 + Math.round(((firstMinute - bar.minuteBeforeWindowEnd) / timeRange) * 616),
      low: priceY(bar.low),
      high: priceY(bar.high),
      bodyTop: openY <= closeY ? openY : closeY,
      bodyBottom: openY >= closeY ? openY : closeY,
    })
  }
  return {
    width: 640,
    height: 384,
    plot: { left: 12, right: 628, top: 16, bottom: 252 },
    bodyWidth: Math.max(1, Math.min(5, Math.floor(616 / timeRange / 3))),
    priceY,
    bars: projected,
  }
}
