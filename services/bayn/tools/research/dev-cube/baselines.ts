import { Result } from 'effect'

import {
  baskets,
  capital as noiseCapital,
  createReplay,
  netAt,
  prepare,
  selectionCost as noiseSelectionCost,
  type Day,
  type Symbol as NoiseSymbol,
  type Trial as NoiseTrial,
} from '@/tools/noise-area-study-replay'
import {
  CubeExportErrorReason,
  DevCubeExportError,
  exportError,
  type BaselineReturnRow,
  type DevCubeInputDataset,
} from '@/tools/research/dev-cube/schema'
import { etfs } from '@/tools/research/etf/pure-etf-dual-horizon-data'
import { noiseRosters } from '@/tools/research/etf/pure-etf-dual-horizon-noise'

export const dailySymbols = new Set<string>(etfs)
export const intradaySymbols = new Set<string>(noiseRosters.I1)
const b0BaselineTrial: NoiseTrial = {
  id: 'B0/30/1.4/opposite_band/inverse_vol_parity',
  basket: 'B0',
  minutes: 30,
  band: 1.4,
  exit: 'opposite_band',
  sizing: 'inverse_vol_parity',
}
const b0Symbols = new Set<string>(baskets.B0)

/**
 * Compute causal development-split baseline daily returns (B0 when intraday bars are present)
 * strictly from the already-cutoff-filtered dev frames (<= devCutoff).
 */
export const computeDevBaselineReturns = (
  dataset: Pick<DevCubeInputDataset, 'calendar' | 'dailyBars' | 'intradayBars'>,
): Result.Result<readonly BaselineReturnRow[], DevCubeExportError> => {
  if (dataset.calendar.length < 2) {
    return Result.succeed([])
  }

  const sortedCalendar = [...dataset.calendar].toSorted((a, b) => a.date.localeCompare(b.date))

  let b0Returns: ReadonlyMap<string, number> | undefined
  if (dataset.intradayBars !== undefined && dataset.intradayBars.length > 0 && sortedCalendar.length >= 15) {
    const intradayByDate = new Map<
      string,
      {
        readonly slots: number
        readonly bars: Map<
          NoiseSymbol,
          ({ open: number; high: number; low: number; close: number; volume: number; vwap: number } | undefined)[]
        >
      }
    >()
    for (const session of sortedCalendar) {
      intradayByDate.set(session.date, {
        slots: Math.trunc(session.minutes / 5),
        bars: new Map(),
      })
    }
    for (const bar of dataset.intradayBars) {
      if (!b0Symbols.has(bar.symbol)) continue
      const entry = intradayByDate.get(bar.date)
      if (entry === undefined || bar.slot < 0 || bar.slot >= entry.slots) continue
      const sym = bar.symbol as NoiseSymbol
      let series = entry.bars.get(sym)
      if (series === undefined) {
        series = Array.from({ length: entry.slots })
        entry.bars.set(sym, series)
      }
      series[bar.slot] = {
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: bar.volume,
        vwap: bar.vwap,
      }
    }

    const hasAllB0Sessions = sortedCalendar.every((session) => {
      const entry = intradayByDate.get(session.date)
      return entry !== undefined && baskets.B0.every((symbol) => entry.bars.has(symbol))
    })
    if (hasAllB0Sessions) {
      const days: Day[] = sortedCalendar.map((session) => {
        const entry = intradayByDate.get(session.date)
        return {
          date: session.date,
          slots: entry?.slots ?? Math.trunc(session.minutes / 5),
          bars: entry?.bars ?? new Map(),
        }
      })
      const b0Replay = Result.try({
        try: () => {
          const out = new Map<string, number>()
          for (const day of prepare(days, baskets.B0)) {
            const ledger = createReplay(day)(b0BaselineTrial)
            const net = netAt(ledger, noiseSelectionCost)
            if (net === null || !Number.isFinite(net)) {
              throw new Error(`Unresolved causal B0 intraday exit on ${day.date}`)
            }
            out.set(day.date, net / noiseCapital)
          }
          return out
        },
        catch: (cause) =>
          exportError(CubeExportErrorReason.InvalidRowData, 'Failed to simulate causal B0 dev baseline', { cause }),
      })
      if (Result.isFailure(b0Replay)) return Result.fail(b0Replay.failure)
      b0Returns = b0Replay.success
    }
  }

  if (b0Returns === undefined) {
    return Result.succeed([])
  }

  const rows: BaselineReturnRow[] = []
  for (const session of sortedCalendar) {
    const b0 = b0Returns.get(session.date)
    if (b0 !== undefined && !Number.isFinite(b0)) {
      return Result.fail(
        exportError(CubeExportErrorReason.InvalidRowData, `Non-finite computed baseline return on ${session.date}`, {
          date: session.date,
        }),
      )
    }
    rows.push({
      date: session.date,
      ...(b0 === undefined ? {} : { B0: b0 }),
    })
  }
  return Result.succeed(rows)
}
