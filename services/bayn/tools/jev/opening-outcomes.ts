import { Result } from 'effect'
import { cryptoMaximumTakerFeeBps } from '../../src/broker/crypto-fees'
import { applyV59BasketHedgePolicy, type V59XenonFilterDecision } from '../../src/jev/v59-xenon-jev-questions'
import { quantityScale } from '../../src/quantity'
import { calculateSessionFees, type FeeInput } from '../../src/strategy/execution-model/fees'
import { intradayExecutionModel } from '../../src/strategy/intraday-market'
import { usdToMicros, type XenonPlannedEnterOrder } from '../../src/strategy/xenon-intraday-core/signals'

export interface OpeningBar {
  readonly symbol: string
  readonly minute: number
  readonly open: number
  readonly high: number
  readonly low: number
  readonly close: number
  readonly volume: number
}

const firstFullMinuteAfterDecision = 3
const openingLeg = (order: XenonPlannedEnterOrder, bars: readonly OpeningBar[]) => {
  const entryMinute = firstFullMinuteAfterDecision
  const { symbol, bracketMicros } = order
  const minutes = new Map(bars.filter((bar) => bar.symbol === symbol).map((bar) => [bar.minute, bar]))
  const entry = minutes.get(entryMinute)?.open
  if (entry === undefined || !(entry > 0)) return null
  const long = order.side === 'LONG'
  const stop = Number(bracketMicros.stopPriceMicros) / 1e6
  const limit = Number(bracketMicros.stopLimitPriceMicros) / 1e6
  const shares = Math.floor(order.notionalUsd / entry)
  if (shares < 1 || (long ? entry <= stop : entry >= stop)) return null
  const horizon = order.tag.startsWith('F3_W1A_') ? 29 : entryMinute + order.maxHoldMinutes - 1
  for (let minute = entryMinute; minute <= horizon; minute++) {
    const bar = minutes.get(minute)
    if (bar === undefined || !(bar.volume > 0 && bar.low > 0 && Number.isFinite(bar.high))) return null
    if (!(bar.low <= Math.min(bar.open, bar.close) && bar.high >= Math.max(bar.open, bar.close))) return null
    const stopped = long ? bar.low <= stop : bar.high >= stop
    if (!stopped && minute < horizon) continue
    if (stopped && (long ? bar.open < limit : bar.open > limit)) return null
    const exit = stopped ? (long ? Math.min(stop, bar.open) : Math.max(stop, bar.open)) : bar.close
    const quantityAtoms = BigInt(shares) * quantityScale
    return [
      { symbol, side: 'buy', quantityAtoms, notionalMicros: usdToMicros((long ? entry : exit) * shares) },
      { symbol, side: 'sell', quantityAtoms, notionalMicros: usdToMicros((long ? exit : entry) * shares) },
    ] as const
  }
  return null
}

export const openingOutcome = ({
  orders,
  decisionsBySymbol,
  bars,
  sessionDate,
}: {
  readonly orders: readonly XenonPlannedEnterOrder[]
  readonly decisionsBySymbol: Readonly<Record<string, V59XenonFilterDecision>>
  readonly bars: readonly OpeningBar[]
  readonly sessionDate: string
}) => {
  const { admittedOrders } = applyV59BasketHedgePolicy({ orders, decisionsBySymbol })
  const missing: string[] = []
  const symbols = admittedOrders.map((order) => order.symbol)
  const fills: FeeInput[] = []
  let netUsd = 0
  const costPerSide = 3 / 10_000
  for (const order of admittedOrders) {
    const leg = openingLeg(order, bars)
    if (leg === null) {
      missing.push(order.symbol)
      continue
    }
    fills.push(...leg)
    const [buy, sell] = leg.map((fill) => Number(fill.notionalMicros) / 1e6)
    netUsd += sell - buy - (sell + buy) * costPerSide
  }
  if (missing.length > 0) return { netUsd: null, trades: 0, symbols, missing }
  const fees = Result.getOrThrow(
    calculateSessionFees(fills, intradayExecutionModel, 1_000_000n, cryptoMaximumTakerFeeBps, sessionDate),
  )
  return { netUsd: netUsd - Number(fees.totalMicros) / 1e6, trades: symbols.length, symbols, missing }
}
