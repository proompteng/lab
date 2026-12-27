import type { IntradayBar, IntradayTape, Panel } from './model'

export const bar = (open: number, close = open, volume = 100_000): IntradayBar => ({
  open,
  close,
  high: Math.max(open, close) + 0.05,
  low: Math.min(open, close) - 0.05,
  vwap: (open + close) / 2,
  volume,
})

const tape = (series: readonly IntradayBar[], symbols: readonly string[]): Panel =>
  Object.fromEntries(symbols.map((symbol) => [symbol, series]))

export const leaders = ['SMH', 'NVDA', 'TLT', 'QQQ', 'XBI']
export const followers = ['AMD', 'TSLA', 'LRCX', 'SHOP', 'VRTX']
const opening = ['AMD', 'MU', 'AVGO', 'PLTR', 'NFLX', 'HOOD', 'SMCI', 'MSTR', 'TSLA']

// Fixed prior panels with non-degenerate OLS, residual and same-time volatility.
export const history: IntradayTape[] = Array.from({ length: 40 }, (_, i) => {
  const move = ((i % 5) - 2) * 0.08
  const lead = Array.from({ length: 78 }, () => bar(100, 100 + move))
  const lag = Array.from({ length: 78 }, () => bar(100, 100 + move + ((i % 3) - 1) * 0.04))
  const five = { ...tape(lead, leaders), ...tape(lag, followers) }
  return {
    session: new Date(Date.UTC(2026, 8, i + 1)).toISOString().slice(0, 10),
    minutes: 390,
    core: five,
    sectors: five,
    one: tape(
      Array.from({ length: 120 }, () => ({ ...bar(100), high: 102, low: 98 })),
      opening,
    ),
    previousClose: Object.fromEntries(opening.map((symbol) => [symbol, 100])),
  }
})

export const panel = (minutes: 210 | 390, sign = 1, names = 1): IntradayTape => {
  const lead = Array.from({ length: minutes / 5 }, (_, i) => bar(100, i === 2 ? 100 + sign * 0.32 : 100, 250_000))
  const five = {
    ...tape(lead, leaders),
    ...tape(
      Array.from({ length: minutes / 5 }, () => bar(100)),
      followers,
    ),
  }
  const stock = Array.from({ length: 120 }, (_, i) =>
    i === 0 ? bar(101, 101, 200_000) : i < 5 ? bar(101, 101.2, 200_000) : bar(101.3, 101.5, 200_000),
  )
  const qqq = Array.from({ length: 120 }, () => bar(100, 99.9))
  const namesInPlay = opening.slice(0, names)
  return {
    session: '2026-11-27',
    minutes,
    core: five,
    sectors: five,
    previousClose: Object.fromEntries(namesInPlay.map((symbol) => [symbol, 100])),
    one: { ...tape(stock, namesInPlay), QQQ: qqq, SMH: Array.from({ length: 120 }, () => bar(100, 101)), TLT: qqq },
  }
}
