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

export type OpeningUnpricedReason =
  | 'MISSING_ENTRY_BAR'
  | 'ENTRY_PAST_STOP'
  | 'MISSING_BAR'
  | 'INVALID_BAR'
  | 'STOP_LIMIT_GAP_THROUGH'

const firstFullMinuteAfterDecision = 3
const resumedTafFeeDate = '2027-01-04'

type OpeningLegResult =
  | {
      readonly ok: true
      readonly fills: readonly [FeeInput, FeeInput]
      readonly entryUsd: number
      readonly stopped: boolean
    }
  | {
      readonly ok: false
      readonly reason: OpeningUnpricedReason
      readonly gapFills: readonly [FeeInput, FeeInput] | null
    }

const isValidBar = (bar: OpeningBar): boolean =>
  Number.isFinite(bar.open) &&
  Number.isFinite(bar.high) &&
  Number.isFinite(bar.low) &&
  Number.isFinite(bar.close) &&
  Number.isFinite(bar.volume) &&
  bar.volume > 0 &&
  bar.low > 0 &&
  bar.low <= Math.min(bar.open, bar.close) &&
  bar.high >= Math.max(bar.open, bar.close)

const indexBars = (symbol: string, bars: readonly OpeningBar[]) => {
  const minutes = new Map<number, OpeningBar | null>()
  for (const bar of bars) {
    if (bar.symbol === symbol) minutes.set(bar.minute, minutes.has(bar.minute) ? null : bar)
  }
  return minutes
}

type ExcursionOutcome = 'FAVORABLE_FIRST' | 'STOP_FIRST' | 'AMBIGUOUS' | 'NEITHER' | 'UNOBSERVED'

// This measures the chart question on a fixed window, even for rejected legs.
// The emerald reference is independent of the broker's take-profit order.
export function openingExcursion30m(
  order: XenonPlannedEnterOrder,
  favorablePrice: number,
  bars: readonly OpeningBar[],
): ExcursionOutcome {
  const minutes = indexBars(order.symbol, bars)
  const stop = Number(order.bracketMicros.stopPriceMicros) / 1e6
  const long = order.side === 'LONG'
  if (
    !Number.isFinite(stop) ||
    stop <= 0 ||
    !Number.isFinite(favorablePrice) ||
    favorablePrice <= 0 ||
    (long ? favorablePrice <= stop : favorablePrice >= stop)
  )
    return 'UNOBSERVED'
  for (let i = firstFullMinuteAfterDecision; i < firstFullMinuteAfterDecision + 30; i++) {
    const bar = minutes.get(i)
    if (bar === undefined || bar === null || !isValidBar(bar)) return 'UNOBSERVED'
    if (long ? bar.open >= favorablePrice : bar.open <= favorablePrice) return 'FAVORABLE_FIRST'
    if (long ? bar.open <= stop : bar.open >= stop) return 'STOP_FIRST'
    const favorable = long ? bar.high >= favorablePrice : bar.low <= favorablePrice
    const stopped = long ? bar.low <= stop : bar.high >= stop
    if (favorable && stopped) return 'AMBIGUOUS'
    if (favorable) return 'FAVORABLE_FIRST'
    if (stopped) return 'STOP_FIRST'
  }
  return 'NEITHER'
}

const evaluateOpeningLeg = (order: XenonPlannedEnterOrder, bars: readonly OpeningBar[]): OpeningLegResult => {
  const entryMinute = firstFullMinuteAfterDecision
  const { symbol, bracketMicros } = order
  const minutes = indexBars(symbol, bars)
  const first = minutes.get(entryMinute)
  if (first === undefined) return { ok: false, reason: 'MISSING_ENTRY_BAR', gapFills: null }
  if (first === null || !isValidBar(first)) return { ok: false, reason: 'INVALID_BAR', gapFills: null }
  const entry = first.open
  const long = order.side === 'LONG'
  const stop = Number(bracketMicros.stopPriceMicros) / 1e6
  const limit = Number(bracketMicros.stopLimitPriceMicros) / 1e6
  const shares = Math.floor(order.notionalUsd / entry)
  if (shares < 1 || (long ? entry <= stop : entry >= stop)) {
    return { ok: false, reason: 'ENTRY_PAST_STOP', gapFills: null }
  }
  const quantityAtoms = BigInt(shares) * quantityScale
  const toFills = (exit: number): readonly [FeeInput, FeeInput] => [
    { symbol, side: 'buy', quantityAtoms, notionalMicros: usdToMicros((long ? entry : exit) * shares) },
    { symbol, side: 'sell', quantityAtoms, notionalMicros: usdToMicros((long ? exit : entry) * shares) },
  ]
  const horizon = order.tag.startsWith('F3_W1A_') ? 29 : entryMinute + order.maxHoldMinutes - 1
  for (let minute = entryMinute; minute <= horizon; minute++) {
    const bar = minutes.get(minute)
    if (bar === undefined) return { ok: false, reason: 'MISSING_BAR', gapFills: null }
    if (bar === null || !isValidBar(bar)) return { ok: false, reason: 'INVALID_BAR', gapFills: null }
    const stopped = long ? bar.low <= stop : bar.high >= stop
    if (!stopped && minute < horizon) continue
    if (stopped && (long ? bar.open < limit : bar.open > limit)) {
      return {
        ok: false,
        reason: 'STOP_LIMIT_GAP_THROUGH',
        gapFills: Number.isFinite(bar.open) && bar.open > 0 ? toFills(bar.open) : null,
      }
    }
    const exit = stopped ? (long ? Math.min(stop, bar.open) : Math.max(stop, bar.open)) : bar.close
    const fills = toFills(exit)
    return {
      ok: true,
      fills,
      entryUsd: Number(fills[order.side === 'LONG' ? 0 : 1].notionalMicros) / 1e6,
      stopped,
    }
  }
  return { ok: false, reason: 'MISSING_BAR', gapFills: null }
}

const openingLeg = (order: XenonPlannedEnterOrder, bars: readonly OpeningBar[]) => {
  const result = evaluateOpeningLeg(order, bars)
  return result.ok ? result.fills : null
}

const afterCosts = (fills: readonly FeeInput[], sessionDate: string, costBps: 3 | 6) => {
  const fees = Result.getOrThrow(
    calculateSessionFees(fills, intradayExecutionModel, 1_000_000n, cryptoMaximumTakerFeeBps, sessionDate),
  )
  const costPerSide = costBps / 10_000
  const proceeds = fills.reduce((net, fill) => {
    const notional = Number(fill.notionalMicros) / 1e6
    return net + (fill.side === 'buy' ? -notional : notional) - notional * costPerSide
  }, 0)
  return proceeds - Number(fees.totalMicros) / 1e6
}

export type OpeningLegDetail =
  | {
      readonly ok: true
      readonly netUsd: number
      readonly netBps: number
      readonly sixBpsNetUsd: number
      readonly resumedTaf2027NetUsd: number
      readonly stopped: boolean
      readonly entryUsd: number
    }
  | {
      readonly ok: false
      readonly reason: OpeningUnpricedReason
      readonly gapOpenMarkUsd: number | null
    }

export const openingLegDetail = (
  order: XenonPlannedEnterOrder,
  bars: readonly OpeningBar[],
  sessionDate: string,
  options?: { readonly feeDate?: string },
): OpeningLegDetail => {
  const feeDate = options?.feeDate ?? sessionDate
  const result = evaluateOpeningLeg(order, bars)
  if (!result.ok) {
    return {
      ok: false,
      reason: result.reason,
      gapOpenMarkUsd: result.gapFills === null ? null : afterCosts(result.gapFills, feeDate, 3),
    }
  }
  const netUsd = afterCosts(result.fills, feeDate, 3)
  return {
    ok: true,
    netUsd,
    netBps: (netUsd * 10_000) / result.entryUsd,
    sixBpsNetUsd: afterCosts(result.fills, feeDate, 6),
    resumedTaf2027NetUsd: afterCosts(result.fills, resumedTafFeeDate, 3),
    stopped: result.stopped,
    entryUsd: result.entryUsd,
  }
}

export const openingLegMark = (order: XenonPlannedEnterOrder, bars: readonly OpeningBar[], sessionDate: string) => {
  const fills = openingLeg(order, bars)
  if (fills === null) return null
  const netUsd = afterCosts(fills, sessionDate, 3)
  const entryUsd = Number(fills[order.side === 'LONG' ? 0 : 1].notionalMicros) / 1e6
  return { netUsd, netBps: (netUsd * 10_000) / entryUsd }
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
  return openingBasketMark(admittedOrders, bars, sessionDate)
}

export interface OpeningBasketReport {
  readonly netUsd: number | null
  readonly sixBpsNetUsd: number | null
  readonly resumedTaf2027NetUsd: number | null
  readonly trades: number
  readonly symbols: string[]
  readonly missing: string[]
  readonly unpricedReasons: Record<string, OpeningUnpricedReason>
  readonly legNetUsdBySymbol: Record<string, number>
  readonly gapThroughSymbols: string[]
  readonly gapThroughOpenMarkUsd: number | null
}

export function openingBasketReport(
  admittedOrders: readonly XenonPlannedEnterOrder[],
  bars: readonly OpeningBar[],
  sessionDate: string,
): OpeningBasketReport {
  const missing: string[] = []
  const symbols = admittedOrders.map((order) => order.symbol)
  const unpricedReasons: Record<string, OpeningUnpricedReason> = {}
  const legNetUsdBySymbol: Record<string, number> = {}
  const gapThroughSymbols: string[] = []
  const fills: FeeInput[] = []
  const allGapFills: FeeInput[] = []
  for (const order of admittedOrders) {
    const leg = evaluateOpeningLeg(order, bars)
    if (!leg.ok) {
      missing.push(order.symbol)
      unpricedReasons[order.symbol] = leg.reason
      if (leg.reason === 'STOP_LIMIT_GAP_THROUGH') {
        gapThroughSymbols.push(order.symbol)
        if (leg.gapFills !== null) allGapFills.push(...leg.gapFills)
      }
      continue
    }
    fills.push(...leg.fills)
    allGapFills.push(...leg.fills)
    legNetUsdBySymbol[order.symbol] = afterCosts(leg.fills, sessionDate, 3)
  }
  if (missing.length > 0) {
    const allMissingGapThrough =
      missing.every((symbol) => unpricedReasons[symbol] === 'STOP_LIMIT_GAP_THROUGH') &&
      allGapFills.length === admittedOrders.length * 2
    return {
      netUsd: null,
      sixBpsNetUsd: null,
      resumedTaf2027NetUsd: null,
      trades: 0,
      symbols,
      missing,
      unpricedReasons,
      legNetUsdBySymbol,
      gapThroughSymbols,
      gapThroughOpenMarkUsd: allMissingGapThrough ? afterCosts(allGapFills, sessionDate, 3) : null,
    }
  }
  if (admittedOrders.length === 0) {
    return {
      netUsd: 0,
      sixBpsNetUsd: 0,
      resumedTaf2027NetUsd: 0,
      trades: 0,
      symbols: [],
      missing: [],
      unpricedReasons: {},
      legNetUsdBySymbol: {},
      gapThroughSymbols: [],
      gapThroughOpenMarkUsd: null,
    }
  }
  return {
    netUsd: afterCosts(fills, sessionDate, 3),
    sixBpsNetUsd: afterCosts(fills, sessionDate, 6),
    resumedTaf2027NetUsd: afterCosts(fills, resumedTafFeeDate, 3),
    trades: symbols.length,
    symbols,
    missing: [],
    unpricedReasons: {},
    legNetUsdBySymbol,
    gapThroughSymbols: [],
    gapThroughOpenMarkUsd: null,
  }
}

export function openingBasketMark(
  admittedOrders: readonly XenonPlannedEnterOrder[],
  bars: readonly OpeningBar[],
  sessionDate: string,
) {
  const report = openingBasketReport(admittedOrders, bars, sessionDate)
  return {
    netUsd: report.netUsd,
    trades: report.trades,
    symbols: report.symbols,
    missing: report.missing,
  }
}

export function openingBasketStress(
  orders: readonly XenonPlannedEnterOrder[],
  bars: readonly OpeningBar[],
  sessionDate: string,
) {
  if (orders.length === 0) return null
  const fills: FeeInput[] = []
  const directional: FeeInput[] = []
  let filledNetUsd = 0
  let directionalNetUsd = 0
  for (const order of orders) {
    const leg = evaluateOpeningLeg(order, bars)
    if (!leg.ok) return null
    const signed = order.side === 'LONG' ? leg.entryUsd : -leg.entryUsd
    filledNetUsd += signed
    fills.push(...leg.fills)
    if (order.tag !== 'F1_MEGA_HEDGE') {
      directional.push(...leg.fills)
      directionalNetUsd += signed
    }
  }
  return {
    sixBpsNetUsd: afterCosts(fills, sessionDate, 6),
    hedge:
      directional.length === fills.length
        ? null
        : {
            netExposureBeforeUsd: Math.abs(directionalNetUsd),
            netExposureAfterUsd: Math.abs(filledNetUsd),
            directionalOnlyMarkUsd: afterCosts(directional, sessionDate, 3),
          },
  }
}
