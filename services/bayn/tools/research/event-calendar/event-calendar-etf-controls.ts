import { baskets, capital, createReplay, type Day, netAt, prepare, splits } from '@/tools/noise-area-study-replay'
import { base } from '@/tools/research-10yr-qqq-smh-conditioning'
import { foldBounds, requireAlignedSessions } from '@/tools/research-lib/calendar'
import { sum } from '@/tools/research-lib/statistics'
import { assets, type Session } from '@/tools/vol-regime-carry-data'

type Control = 'B0'

// Independent published control oracles, in Train / Validation / Holdout / Full order.
const b0Dollars = [
  [2, [33107.45, 29982.77, 40443.36, 103533.58]],
  [5, [14806, 23345.9, 31628.26, 69780.16]],
] as const

export const prepareControls = (daily: readonly Session[], intraday: readonly Day[]) => {
  requireAlignedSessions(daily, intraday)
  const dates = daily.map(({ date }) => date)
  const folds = [
    ...Object.values(splits),
    { first: splits.train.first, last: splits.holdout.last, count: dates.length },
  ]
  const check = (
    id: Control,
    references: readonly (readonly [number, readonly number[]])[],
    path: (cost: number) => readonly { readonly net: number }[],
    aggregate: (returns: readonly number[]) => number,
    tolerance: number,
  ) =>
    references.map(([roundTripBps, pinned]) => {
      const net = path(roundTripBps).map(({ net }) => net)
      const reproduced = folds.map((fold, j) => {
        const { first, end } = foldBounds(dates, fold.first, fold.last, fold.count)
        const actual = aggregate(net.slice(first, end))
        if (!(Math.abs(actual - pinned[j]) < tolerance))
          throw new Error(`Published ${id} control mismatch at ${roundTripBps} bp: ${fold.first} to ${fold.last}`)
        return actual
      })
      return { roundTripBps, pinned, reproduced }
    })

  const b0Ledger = Array.from(prepare(intraday, baskets.B0), (day) => {
    let gross = 0
    const ledger = createReplay(day)(base, baskets.B0, undefined, {
      budget: capital,
      onFill: ({ entry, exit, quantity }) => {
        gross += quantity * (entry + exit)
      },
    })
    return { ledger, turnover: gross / (2 * capital) }
  })
  const b0At = (bp: number) =>
    b0Ledger.map(({ ledger, turnover }, i) => {
      const pnl = netAt(ledger, bp)
      if (pnl === null) throw new Error(`Unresolved B0 exit: ${dates[i]}`)
      return { date: dates[i], net: pnl / capital, turnover, tradeCount: ledger.trades }
    })
  const spy = daily.map(({ date, bars }, i) => {
    const bar = bars[assets.SPY]
    const previous = i === 0 ? bar?.open : daily[i - 1].bars[assets.SPY]?.close
    if (bar === undefined || previous === undefined) throw new Error(`Missing SPY benchmark: ${date}`)
    return { date, net: bar.close / previous - 1, turnover: 0 }
  })
  const oracle = {
    foldOrder: ['train', 'validation', 'holdout', 'full'],
    B0: check('B0', b0Dollars, b0At, (net) => sum(net) * capital, 0.005),
  }
  return {
    oracle,
    at: (bp: number) => ({ SPY: spy, B0: b0At(bp) }),
  }
}
