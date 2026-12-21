import { Result, Schema } from 'effect'

import type { IntradayBar } from '../market-data/intraday/model'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { isContinuousMarket, regularEquitySessions } from '../market-hours'
import { quantityScale } from '../quantity'
import { defaultXenonIntradayCorePolicy as policy } from '../strategy/xenon-intraday-core/policy'
import {
  XenonIntradayCorePlanner,
  type XenonOpenPosition,
  type XenonPlannedEnterOrder,
  type XenonPlannedOrder,
} from '../strategy/xenon-intraday-core/signals'
import { JevContractError } from './contract'
import type { JevPortfolio } from './portfolio'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import { v52CandidateSymbols } from './v47-equity-policy'
import { XenonHistorySchema, type XenonHistory } from './xenon-history'

const frozenRankingInputs = {
  AAPL: [0.85, 45_000],
  AMD: [1.5, 25_000],
  AMZN: [1.25, 30_000],
  AVGO: [1.25, 28_000],
  COHR: [2.5, 15_000],
  GOOGL: [1.25, 30_000],
  INTC: [1.25, 35_000],
  IWM: [0.4, 180_000],
  META: [2, 35_000],
  MRVL: [2.5, 15_000],
  MSFT: [1.35, 35_000],
  MU: [2, 20_000],
  NFLX: [1.25, 30_000],
  NVDA: [0.85, 45_000],
  QQQ: [0.4, 180_000],
  SMH: [1.25, 35_000],
  TSLA: [1.5, 28_000],
} satisfies Record<(typeof v52CandidateSymbols)[number], [baseHalfSpreadBps: number, tobUsd: number]>

const symbols = v52CandidateSymbols.map((symbol) => {
  const [baseHalfSpreadBps, tobUsd] = frozenRankingInputs[symbol]
  return { symbol, baseHalfSpreadBps, tobUsd, cluster: portfolioRiskClusterForSymbol(symbol) ?? 'OTHER' } as const
})

type Bar = Pick<IntradayBar, 'symbol' | 'eventAt' | 'open' | 'close' | 'volume' | 'final'>

interface XenonObservation {
  readonly snapshot: {
    readonly manifest: Pick<
      StrategyMarketSnapshot['manifest'],
      'calendar' | 'sessionDate' | 'rangeStartAt' | 'rangeEndAt'
    >
    readonly bars: readonly Bar[]
  }
  readonly portfolio?: {
    readonly brokerState: {
      readonly account: Pick<JevPortfolio['brokerState']['account'], 'equityMicros'>
      readonly positions: readonly Pick<
        JevPortfolio['brokerState']['positions'][number],
        'symbol' | 'quantityAtoms' | 'marketPriceMicros'
      >[]
    }
  }
  readonly xenonHistory?: XenonHistory
  readonly xenonFilledSymbols?: readonly string[]
}

const validHistory = Schema.is(XenonHistorySchema)
const invalid = (message: string) => Result.fail(new JevContractError({ message }))

export const xenonOrders = ({
  snapshot: { manifest, bars },
  portfolio,
  xenonHistory,
  xenonFilledSymbols = [],
}: XenonObservation): Result.Result<readonly XenonPlannedOrder[], JevContractError> => {
  const { calendar, sessionDate } = manifest
  const session = isContinuousMarket(calendar)
    ? undefined
    : regularEquitySessions(calendar).find((day) => day.date === sessionDate)
  if (session === undefined || session.openAt !== manifest.rangeStartAt)
    return invalid('Xenon requires the regular equity session from open')

  const open = Date.parse(session.openAt)
  const totalMinutes = (Date.parse(session.closeAt) - open) / 60_000
  const minute = (Date.parse(manifest.rangeEndAt) - open) / 60_000 - 1
  if (!Number.isInteger(minute) || minute < 0 || minute >= totalMinutes)
    return invalid('Invalid Xenon completed minute')
  if (minute !== 1 && minute !== 29 && minute !== policy.p2MidEntryMinute) return Result.succeed([])
  if (portfolio === undefined) return invalid('Xenon requires a reconciled broker state')
  const equityUsd = Number(portfolio.brokerState.account.equityMicros) / 1_000_000
  if (!Number.isFinite(equityUsd) || equityUsd <= 0) return invalid('Invalid Xenon account equity')

  if (!validHistory(xenonHistory)) return invalid('Xenon requires completed session history')
  const histCloses: number[][] = []
  const histRanges: number[][] = []
  const histDvols: number[][] = []
  for (const day of xenonHistory) {
    if (day.sessionDate >= sessionDate) return invalid('Xenon history includes an incomplete session')
    const closes: number[] = []
    const ranges: number[] = []
    const dollarVolumes: number[] = []
    for (const { symbol } of symbols) {
      const stats = day.symbols[symbol]
      if (stats === undefined) return invalid(`Missing Xenon history for ${symbol}`)
      closes.push(stats.close)
      ranges.push(stats.rangeBps)
      dollarVolumes.push(stats.volume * stats.close)
    }
    histCloses.push(closes)
    histRanges.push(ranges)
    histDvols.push(dollarVolumes)
  }
  const planner = new XenonIntradayCorePlanner(policy)
  planner.importHistory({ histCloses, histRanges, histDvols, lastSymbols: v52CandidateSymbols })
  planner.onSessionStart({
    date: sessionDate,
    equityUsd,
    totalMinutes,
    flattenBeforeCloseMinutes: policy.hardFlatBeforeCloseMinutes,
    symbols,
    hasPrevDay: true,
    prevDay: { close: histCloses.at(-1) ?? null, rangeBps: histRanges.at(-1) ?? null },
  })

  const positions: XenonOpenPosition[] = []
  for (const position of portfolio.brokerState.positions) {
    const shares = Number(position.quantityAtoms) / Number(quantityScale)
    if (shares === 0) continue
    positions.push({
      symbol: position.symbol,
      side: shares > 0 ? 'LONG' : 'SHORT',
      shares: Math.abs(shares),
      markPrice: Number(position.marketPriceMicros) / 1_000_000,
    })
  }

  const bySymbol = new Map<string, Map<number, Bar>>(symbols.map(({ symbol }) => [symbol, new Map()]))
  for (const bar of bars) {
    const byMinute = bySymbol.get(bar.symbol)
    if (byMinute === undefined || !bar.final) continue
    const index = (Date.parse(bar.eventAt) - open) / 60_000
    if (!Number.isInteger(index) || index < 0 || index > minute) continue
    if (byMinute.has(index)) return invalid('Duplicate Xenon bar for the same symbol and minute')
    byMinute.set(index, bar)
  }
  const rows = [...bySymbol.values()]
  const valid = (m: number) => rows.map((row) => row.has(m))
  const closes = (m: number) => rows.map((row) => row.get(m)?.close ?? null)
  const current = (m: number) => ({
    totalMinutes,
    cm: closes(m),
    vm: rows.map((row) => row.get(m)?.volume ?? 0),
    valM: valid(m),
  })
  const remainingReconciledBasketOrders = (orders: readonly XenonPlannedOrder[]) => {
    const reconciled =
      positions.length === xenonFilledSymbols.length &&
      positions.every(
        (position) =>
          xenonFilledSymbols.includes(position.symbol) &&
          orders.some(
            (order) => order.action === 'ENTER' && order.symbol === position.symbol && order.side === position.side,
          ),
      )
    return Result.succeed(reconciled ? orders.filter((order) => !xenonFilledSymbols.includes(order.symbol)) : [])
  }
  if (minute === policy.p2MidEntryMinute) {
    return remainingReconciledBasketOrders(
      planner.onBar(minute, { ...current(minute), positions: [], c150: closes(150), val150: valid(150) }),
    )
  }

  const opening = {
    o0: rows.map((row) => row.get(0)?.open ?? null),
    c0: closes(0),
    val0: valid(0),
  }
  planner.onBar(0, { ...opening, totalMinutes, positions: [] })
  const first = planner.onBar(1, { ...opening, ...current(1), positions: [] })
  if (minute === 1) return remainingReconciledBasketOrders(first)

  const closes0to29 = rows.map((row) => {
    let previous: number | null = null
    return Array.from({ length: 30 }, (_, index) => {
      previous = row.get(index)?.close ?? previous
      return previous
    })
  })
  return Result.succeed(planner.onBar(minute, { ...opening, ...current(minute), positions, closes0to29 }))
}

export const xenonEntryOrders = (observation: XenonObservation) =>
  xenonOrders(observation).pipe(
    Result.map((orders) => orders.filter((order): order is XenonPlannedEnterOrder => order.action === 'ENTER')),
  )
