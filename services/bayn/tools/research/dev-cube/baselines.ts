import { Result } from 'effect'
import { canonicalHashV1Result } from '@/src/hash'
import {
  Profile,
  parameters as macroParameters,
  type Etf,
  universe as macroUniverse,
} from '@/src/strategy/macro-etf-core/policy'
import { closeSnapshotSchema, replayMacroEtfCoreSignals } from '@/src/strategy/macro-etf-core/signals'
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
import { noiseRosters } from '@/tools/research/etf/pure-etf-dual-horizon-noise'
import { type Bar as DailyBar, type DailyFrame } from '@/tools/research/macro-etf-core/macro-etf-core-dual-horizon-data'
import { wave5dTargets } from '@/tools/research/macro-etf-core/macro-etf-core-wave5d'
import { ShareSizing, replayDaily, type DailySession } from '@/tools/research/sizing/three-account-capital-core'

export const dailySymbols = new Set<string>(macroUniverse)
export const intradaySymbols = new Set<string>(noiseRosters.I1)
const optionalMacroSymbols = new Set<Etf>(macroParameters.optionalCandidates)
const requiredMacroSymbols = macroUniverse.filter((symbol) => !optionalMacroSymbols.has(symbol))
const BASELINE_INITIAL_USD = 100_000
const BASELINE_ONE_WAY_BPS = 5 as const
const b0BaselineTrial: NoiseTrial = {
  id: 'B0/30/1.4/opposite_band/inverse_vol_parity',
  basket: 'B0',
  minutes: 30,
  band: 1.4,
  exit: 'opposite_band',
  sizing: 'inverse_vol_parity',
}
const b0Symbols = new Set<string>(baskets.B0)

const equitiesToSimpleReturns = (equities: readonly number[], initialUsd: number): readonly number[] =>
  equities.map((equity, i) => {
    const prior = i === 0 ? initialUsd : (equities[i - 1] ?? initialUsd)
    return equity / prior - 1
  })

/**
 * Compute causal development-split baseline daily returns (F4, O1, and B0 when intraday
 * bars are present) strictly from the already-cutoff-filtered dev frames (<= devCutoff).
 */
export const computeDevBaselineReturns = (
  dataset: Pick<DevCubeInputDataset, 'calendar' | 'dailyBars' | 'intradayBars'>,
): Result.Result<readonly BaselineReturnRow[], DevCubeExportError> => {
  if (dataset.calendar.length < 2 || dataset.dailyBars.length === 0) {
    return Result.succeed([])
  }

  const sortedCalendar = [...dataset.calendar].toSorted((a, b) => a.date.localeCompare(b.date))
  const barsByDate = new Map<string, Map<Etf, DailyBar>>()
  for (const session of sortedCalendar) {
    barsByDate.set(session.date, new Map<Etf, DailyBar>())
  }
  for (const bar of dataset.dailyBars) {
    if (!dailySymbols.has(bar.symbol)) continue
    const bucket = barsByDate.get(bar.date)
    if (bucket === undefined) continue
    bucket.set(bar.symbol as Etf, { open: bar.open, high: bar.high, low: bar.low, close: bar.close })
  }

  const frames: DailyFrame[] = sortedCalendar.map((session) => ({
    date: session.date,
    openAt: session.openMs,
    closeAt: session.openMs + session.minutes * 60_000,
    bars: barsByDate.get(session.date) ?? new Map<Etf, DailyBar>(),
  }))

  const hasFullMacroUniverse = frames.every((frame) => requiredMacroSymbols.every((symbol) => frame.bars.has(symbol)))

  let f4Returns: readonly number[] | undefined
  if (
    hasFullMacroUniverse &&
    frames.length >= macroParameters.warmup + 1 &&
    frames[0]?.date === macroParameters.epoch
  ) {
    const lastFrame = frames[frames.length - 1]
    if (lastFrame !== undefined) {
      const snapshotCalendar = frames.map(({ date, openAt, closeAt }) => ({ date, openAt, closeAt }))
      const snapshot = {
        schema: closeSnapshotSchema,
        datasetVersion: 'bayn-dev-cube-causal-replay',
        adjustment: 'all' as const,
        calendar: snapshotCalendar,
        bars: frames
          .slice(0, -1)
          .map(({ date, closeAt, bars }) =>
            [...bars].map(([symbol, bar]) => ({ date, symbol, availableAt: closeAt, ...bar })),
          ),
      }
      const snapshotHash = canonicalHashV1Result(snapshot)
      if (Result.isFailure(snapshotHash)) {
        return Result.fail(
          exportError(CubeExportErrorReason.InvalidRowData, 'Failed to hash dev close snapshot for F4 baseline', {
            cause: snapshotHash.failure,
          }),
        )
      }
      const f4Signals = replayMacroEtfCoreSignals(
        { schema: 'bayn.macro-etf-core-policy.v1', profile: Profile.F4 },
        { asOf: lastFrame.openAt, snapshot, snapshotHash: snapshotHash.success },
      )
      if (Result.isFailure(f4Signals)) {
        return Result.fail(
          exportError(CubeExportErrorReason.InvalidRowData, 'Failed to replay causal F4 dev baseline', {
            cause: f4Signals.failure,
          }),
        )
      }
      const f4Targets = new Map(f4Signals.success.map(({ executionDate, weights }) => [executionDate, weights]))
      const f4Sessions: DailySession[] = frames.map(({ date, bars }) => ({
        date,
        bars,
        f4: f4Targets.get(date),
        o1: undefined,
      }))
      const f4Equities = Result.try({
        try: () => replayDaily(f4Sessions, BASELINE_INITIAL_USD, 'f4', ShareSizing.Fractional, BASELINE_ONE_WAY_BPS),
        catch: (cause) =>
          exportError(CubeExportErrorReason.InvalidRowData, 'Failed to simulate causal F4 dev baseline', { cause }),
      })
      if (Result.isFailure(f4Equities)) return Result.fail(f4Equities.failure)
      f4Returns = equitiesToSimpleReturns(f4Equities.success, BASELINE_INITIAL_USD)
    }
  }

  let o1Returns: readonly number[] | undefined
  if (hasFullMacroUniverse && frames.length >= 2) {
    const o1Equities = Result.try({
      try: () => {
        const o1 = wave5dTargets(frames)
        const o1Sessions: DailySession[] = frames.map(({ date, bars }, i) => ({
          date,
          bars,
          f4: undefined,
          o1: i === 0 ? undefined : o1[i - 1],
        }))
        return replayDaily(o1Sessions, BASELINE_INITIAL_USD, 'o1', ShareSizing.Fractional, BASELINE_ONE_WAY_BPS)
      },
      catch: (cause) =>
        exportError(CubeExportErrorReason.InvalidRowData, 'Failed to simulate causal O1 dev baseline', { cause }),
    })
    if (Result.isFailure(o1Equities)) return Result.fail(o1Equities.failure)
    o1Returns = equitiesToSimpleReturns(o1Equities.success, BASELINE_INITIAL_USD)
  }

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

  if (f4Returns === undefined && o1Returns === undefined && b0Returns === undefined) {
    return Result.succeed([])
  }

  const rows: BaselineReturnRow[] = []
  for (const [i, session] of sortedCalendar.entries()) {
    const b0 = b0Returns?.get(session.date)
    const f4 = f4Returns?.[i]
    const o1 = o1Returns?.[i]
    if (
      (b0 !== undefined && !Number.isFinite(b0)) ||
      (f4 !== undefined && !Number.isFinite(f4)) ||
      (o1 !== undefined && !Number.isFinite(o1))
    ) {
      return Result.fail(
        exportError(CubeExportErrorReason.InvalidRowData, `Non-finite computed baseline return on ${session.date}`, {
          date: session.date,
        }),
      )
    }
    rows.push({
      date: session.date,
      ...(b0 === undefined ? {} : { B0: b0 }),
      ...(f4 === undefined ? {} : { F4: f4 }),
      ...(o1 === undefined ? {} : { O1: o1 }),
    })
  }
  return Result.succeed(rows)
}
