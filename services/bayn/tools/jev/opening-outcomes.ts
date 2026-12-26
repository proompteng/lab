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

export type OpeningLegExecutionStatus = 'FILLED' | 'PARTIALLY_FILLED' | 'UNFILLED' | 'ABORTED' | 'REJECTED'

export type OpeningLegExitReason =
  | 'PROTECTIVE_STOP'
  | 'XENON_UNMATCHED_OPENING'
  | 'W1A_REBALANCE_MARK'
  | 'MAXIMUM_HOLD'
  | 'EXPLICIT_EXIT'

export type OpeningBasketExecutionState =
  | 'NO_FILLS'
  | 'HEDGED_COMPLETE'
  | 'PARTIALLY_HEDGED'
  | 'ABORTED_HEDGE_UNWOUND'
  | 'STRANDED_UNHEDGED'

export interface OpeningOrderExecution {
  readonly symbol: string
  readonly status: OpeningLegExecutionStatus
  readonly fillMinute?: number
  readonly fillPriceUsd?: number
  readonly filledQuantityAtoms?: string
  readonly exitMinute?: number
  readonly exitPriceUsd?: number
  readonly reason?: string
}

export interface OpeningExecutionOptions {
  readonly unmatchedPolicy?: 'XENON_UNMATCHED_OPENING' | 'STRANDED_MAX_HOLD'
  readonly unwindMinute?: number
  readonly sessionLastMinute?: number
  readonly executionCostBps?: 0 | 3 | 6
}

export interface OpeningLegExecutionDetail {
  readonly symbol: string
  readonly side: XenonPlannedEnterOrder['side']
  readonly tag: XenonPlannedEnterOrder['tag']
  readonly status: 'FILLED' | 'PARTIALLY_FILLED'
  readonly fillMinute: number
  readonly entryPriceUsd: number | null
  readonly filledShares: number | null
  readonly plannedShares: number | null
  readonly fillRatio: number | null
  readonly entryUsd: number | null
  readonly exitMinute: number | null
  readonly exitPriceUsd: number | null
  readonly exitReason: OpeningLegExitReason | null
  readonly stopped: boolean | null
  readonly netUsd: number | null
  readonly netBps: number | null
  readonly unpricedReason: OpeningUnpricedReason | null
  readonly gapOpenMarkUsd: number | null
}

export interface OpeningUnfilledLeg {
  readonly symbol: string
  readonly side: XenonPlannedEnterOrder['side']
  readonly tag: XenonPlannedEnterOrder['tag']
  readonly status: 'UNFILLED' | 'ABORTED' | 'REJECTED'
  readonly reason: string | null
}

export interface OpeningExecutionOutcomeReport {
  readonly executionState: OpeningBasketExecutionState
  readonly unhedged: boolean
  readonly unmatchedPolicy: 'XENON_UNMATCHED_OPENING' | 'STRANDED_MAX_HOLD'
  readonly unwindMinute: number
  readonly netUsd: number | null
  readonly sixBpsNetUsd: number | null
  readonly resumedTaf2027NetUsd: number | null
  readonly gapThroughOpenMarkUsd: number | null
  readonly plannedNotionalUsd: number
  readonly filledGrossNotionalUsd: number
  readonly filledNetExposureUsd: number
  readonly hedgeCoverageRatio: number | null
  readonly filledLegs: readonly OpeningLegExecutionDetail[]
  readonly unfilledLegs: readonly OpeningUnfilledLeg[]
  readonly simultaneousBenchmarkNetUsd: number | null
  readonly executionDriftUsd: number | null
}

const firstFullMinuteAfterDecision = 3
const defaultUnwindMinute = 5
const resumedTafFeeDate = '2027-01-04'

interface OpeningLegEvalConfig {
  readonly entryMinute?: number
  readonly entryPriceUsd?: number
  readonly filledQuantityAtoms?: string
  readonly horizonMinute?: number
  readonly exitPriceOverrideUsd?: number
  readonly normalExitReason?: OpeningLegExitReason
}

type OpeningLegResult =
  | {
      readonly ok: true
      readonly fills: readonly [FeeInput, FeeInput]
      readonly entryUsd: number
      readonly stopped: boolean
      readonly entryMinute: number
      readonly entryPriceUsd: number
      readonly exitMinute: number
      readonly exitPriceUsd: number
      readonly exitReason: OpeningLegExitReason
      readonly filledShares: number
      readonly plannedShares: number
    }
  | {
      readonly ok: false
      readonly reason: OpeningUnpricedReason
      readonly gapFills: readonly [FeeInput, FeeInput] | null
      readonly entryMinute: number
      readonly entryPriceUsd: number | null
      readonly exitMinute: number | null
      readonly exitPriceUsd: number | null
      readonly filledShares: number | null
      readonly plannedShares: number | null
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

const buildSymbolMinuteMap = (symbol: string, bars: readonly OpeningBar[]) => {
  const minutes = new Map<number, OpeningBar>()
  const duplicateMinutes = new Set<number>()
  for (const bar of bars) {
    if (bar.symbol !== symbol) continue
    if (minutes.has(bar.minute)) {
      duplicateMinutes.add(bar.minute)
    } else {
      minutes.set(bar.minute, bar)
    }
  }
  return { minutes, duplicateMinutes }
}

const evaluateOpeningLeg = (
  order: XenonPlannedEnterOrder,
  bars: readonly OpeningBar[],
  config?: OpeningLegEvalConfig,
): OpeningLegResult => {
  const entryMinute = config?.entryMinute ?? firstFullMinuteAfterDecision
  const { symbol, bracketMicros } = order
  const { minutes, duplicateMinutes } = buildSymbolMinuteMap(symbol, bars)
  const fail = (
    reason: OpeningUnpricedReason,
    extra?: {
      readonly gapFills?: readonly [FeeInput, FeeInput] | null
      readonly entryPriceUsd?: number | null
      readonly exitMinute?: number | null
      readonly exitPriceUsd?: number | null
      readonly filledShares?: number | null
      readonly plannedShares?: number | null
    },
  ): OpeningLegResult => ({
    ok: false,
    reason,
    gapFills: extra?.gapFills ?? null,
    entryMinute,
    entryPriceUsd: extra?.entryPriceUsd ?? null,
    exitMinute: extra?.exitMinute ?? null,
    exitPriceUsd: extra?.exitPriceUsd ?? null,
    filledShares: extra?.filledShares ?? null,
    plannedShares: extra?.plannedShares ?? null,
  })
  if (duplicateMinutes.has(entryMinute)) return fail('INVALID_BAR')
  const entryBar = minutes.get(entryMinute)
  if (entryBar === undefined) return fail('MISSING_ENTRY_BAR')
  if (!isValidBar(entryBar)) return fail('INVALID_BAR')
  const entry = config?.entryPriceUsd ?? entryBar.open
  if (!(Number.isFinite(entry) && entry > 0)) return fail('INVALID_BAR')
  const long = order.side === 'LONG'
  const stop = Number(bracketMicros.stopPriceMicros) / 1e6
  const limit = Number(bracketMicros.stopLimitPriceMicros) / 1e6
  const plannedShares = Math.floor(order.notionalUsd / entry)
  const shares =
    config?.filledQuantityAtoms !== undefined
      ? Number(BigInt(config.filledQuantityAtoms) / quantityScale)
      : plannedShares
  if (shares < 1 || (long ? entry <= stop : entry >= stop)) {
    return fail('ENTRY_PAST_STOP', { entryPriceUsd: entry, filledShares: shares, plannedShares })
  }
  const quantityAtoms = BigInt(shares) * quantityScale
  const toFills = (exit: number): readonly [FeeInput, FeeInput] => [
    { symbol, side: 'buy', quantityAtoms, notionalMicros: usdToMicros((long ? entry : exit) * shares) },
    { symbol, side: 'sell', quantityAtoms, notionalMicros: usdToMicros((long ? exit : entry) * shares) },
  ]
  const horizon =
    config?.horizonMinute ?? (order.tag.startsWith('F3_W1A_') ? 29 : entryMinute + order.maxHoldMinutes - 1)
  if (horizon < entryMinute) return fail('MISSING_BAR', { entryPriceUsd: entry, filledShares: shares, plannedShares })
  for (let minute = entryMinute; minute <= horizon; minute++) {
    if (duplicateMinutes.has(minute)) {
      return fail('INVALID_BAR', { entryPriceUsd: entry, filledShares: shares, plannedShares })
    }
    const bar = minutes.get(minute)
    if (bar === undefined) {
      return fail('MISSING_BAR', { entryPriceUsd: entry, filledShares: shares, plannedShares })
    }
    if (!isValidBar(bar)) {
      return fail('INVALID_BAR', { entryPriceUsd: entry, filledShares: shares, plannedShares })
    }
    const stopped = long ? bar.low <= stop : bar.high >= stop
    if (!stopped && minute < horizon) continue
    if (stopped && (long ? bar.open < limit : bar.open > limit)) {
      return fail('STOP_LIMIT_GAP_THROUGH', {
        gapFills: Number.isFinite(bar.open) && bar.open > 0 ? toFills(bar.open) : null,
        entryPriceUsd: entry,
        exitMinute: minute,
        exitPriceUsd: bar.open,
        filledShares: shares,
        plannedShares,
      })
    }
    const explicitExit = !stopped && minute === horizon && config?.exitPriceOverrideUsd !== undefined
    const exit = stopped
      ? long
        ? Math.min(stop, bar.open)
        : Math.max(stop, bar.open)
      : explicitExit
        ? config.exitPriceOverrideUsd!
        : bar.close
    const exitReason: OpeningLegExitReason = stopped
      ? 'PROTECTIVE_STOP'
      : explicitExit
        ? 'EXPLICIT_EXIT'
        : (config?.normalExitReason ?? (order.tag.startsWith('F3_W1A_') ? 'W1A_REBALANCE_MARK' : 'MAXIMUM_HOLD'))
    const fills = toFills(exit)
    return {
      ok: true,
      fills,
      entryUsd: Number(fills[order.side === 'LONG' ? 0 : 1].notionalMicros) / 1e6,
      stopped,
      entryMinute,
      entryPriceUsd: entry,
      exitMinute: minute,
      exitPriceUsd: exit,
      exitReason,
      filledShares: shares,
      plannedShares,
    }
  }
  return fail('MISSING_BAR', { entryPriceUsd: entry, filledShares: shares, plannedShares })
}

const openingLeg = (order: XenonPlannedEnterOrder, bars: readonly OpeningBar[]) => {
  const result = evaluateOpeningLeg(order, bars)
  return result.ok ? result.fills : null
}

const afterCosts = (fills: readonly FeeInput[], sessionDate: string, costBps: 0 | 3 | 6) => {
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
  let plannedNetUsd = 0
  let directionalNetUsd = 0
  for (const order of orders) {
    const leg = evaluateOpeningLeg(order, bars)
    if (!leg.ok) return null
    const signed = order.side === 'LONG' ? leg.entryUsd : -leg.entryUsd
    plannedNetUsd += signed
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
            netExposureAfterUsd: Math.abs(plannedNetUsd),
            directionalOnlyMarkUsd: afterCosts(directional, sessionDate, 3),
          },
  }
}

const parsePositiveWholeShareAtoms = (raw: string, label: string): bigint => {
  if (!/^[1-9][0-9]*$/.test(raw)) throw new Error(`Invalid filledQuantityAtoms for ${label}`)
  const atoms = BigInt(raw)
  if (atoms % quantityScale !== 0n) throw new Error(`Fractional filledQuantityAtoms not supported for ${label}`)
  return atoms
}

const isFilledStatus = (status: OpeningLegExecutionStatus): status is 'FILLED' | 'PARTIALLY_FILLED' =>
  status === 'FILLED' || status === 'PARTIALLY_FILLED'

export function reconstructOpeningExecutionOutcome({
  orders,
  executions,
  bars,
  sessionDate,
  options,
}: {
  readonly orders: readonly XenonPlannedEnterOrder[]
  readonly executions: readonly OpeningOrderExecution[]
  readonly bars: readonly OpeningBar[]
  readonly sessionDate: string
  readonly options?: OpeningExecutionOptions
}): OpeningExecutionOutcomeReport {
  const unmatchedPolicy = options?.unmatchedPolicy ?? 'XENON_UNMATCHED_OPENING'
  const unwindMinute = options?.unwindMinute ?? defaultUnwindMinute
  const sessionLastMinute = options?.sessionLastMinute
  const executionCostBps = options?.executionCostBps ?? 3

  if (!Number.isInteger(unwindMinute) || unwindMinute < 2) {
    throw new Error('unwindMinute must be an integer >= 2')
  }
  if (sessionLastMinute !== undefined && (!Number.isInteger(sessionLastMinute) || sessionLastMinute < 2)) {
    throw new Error('sessionLastMinute must be an integer >= 2')
  }

  const orderBySymbol = new Map<string, XenonPlannedEnterOrder>()
  for (const order of orders) {
    if (orderBySymbol.has(order.symbol)) throw new Error(`Duplicate order symbol ${order.symbol}`)
    orderBySymbol.set(order.symbol, order)
  }

  const execBySymbol = new Map<string, OpeningOrderExecution>()
  for (const execution of executions) {
    if (!orderBySymbol.has(execution.symbol)) throw new Error(`Unknown execution symbol ${execution.symbol}`)
    if (execBySymbol.has(execution.symbol)) throw new Error(`Duplicate execution symbol ${execution.symbol}`)
    if (isFilledStatus(execution.status)) {
      if (execution.fillMinute === undefined || !Number.isInteger(execution.fillMinute) || execution.fillMinute < 2) {
        throw new Error(`Filled execution for ${execution.symbol} requires integer fillMinute >= 2`)
      }
      if (
        execution.fillPriceUsd !== undefined &&
        !(Number.isFinite(execution.fillPriceUsd) && execution.fillPriceUsd > 0)
      ) {
        throw new Error(`Invalid fillPriceUsd for ${execution.symbol}`)
      }
      if (execution.filledQuantityAtoms !== undefined) {
        parsePositiveWholeShareAtoms(execution.filledQuantityAtoms, execution.symbol)
      }
      if (
        execution.exitMinute !== undefined &&
        (!Number.isInteger(execution.exitMinute) || execution.exitMinute < execution.fillMinute)
      ) {
        throw new Error(`Invalid exitMinute for ${execution.symbol}`)
      }
      if (
        execution.exitPriceUsd !== undefined &&
        !(Number.isFinite(execution.exitPriceUsd) && execution.exitPriceUsd > 0)
      ) {
        throw new Error(`Invalid exitPriceUsd for ${execution.symbol}`)
      }
      if (execution.exitPriceUsd !== undefined && execution.exitMinute === undefined) {
        throw new Error(`exitPriceUsd requires exitMinute for ${execution.symbol}`)
      }
      if (sessionLastMinute !== undefined && execution.fillMinute > sessionLastMinute) {
        throw new Error(`fillMinute exceeds sessionLastMinute for ${execution.symbol}`)
      }
    } else {
      if (execution.fillMinute !== undefined) {
        throw new Error(`Unfilled execution for ${execution.symbol} must not set fillMinute`)
      }
      if (execution.filledQuantityAtoms !== undefined && execution.filledQuantityAtoms !== '0') {
        throw new Error(`Unfilled execution for ${execution.symbol} must not have non-zero filledQuantityAtoms`)
      }
      if (execution.exitMinute !== undefined || execution.exitPriceUsd !== undefined) {
        throw new Error(`Unfilled execution for ${execution.symbol} must not set exit fields`)
      }
    }
    execBySymbol.set(execution.symbol, execution)
  }

  const plannedNotionalUsd = orders.reduce((sum, o) => sum + o.notionalUsd, 0)
  const simultaneousBenchmarkNetUsd = openingBasketReport(orders, bars, sessionDate).netUsd

  const filledEntries: Array<{
    readonly order: XenonPlannedEnterOrder
    readonly execution: OpeningOrderExecution & {
      readonly status: 'FILLED' | 'PARTIALLY_FILLED'
      readonly fillMinute: number
    }
  }> = []
  const unfilledLegs: OpeningUnfilledLeg[] = []

  for (const order of orders) {
    const exec = execBySymbol.get(order.symbol)
    if (exec === undefined) {
      unfilledLegs.push({
        symbol: order.symbol,
        side: order.side,
        tag: order.tag,
        status: 'UNFILLED',
        reason: null,
      })
      continue
    }
    if (isFilledStatus(exec.status)) {
      filledEntries.push({
        order,
        execution: exec as OpeningOrderExecution & {
          readonly status: 'FILLED' | 'PARTIALLY_FILLED'
          readonly fillMinute: number
        },
      })
    } else {
      unfilledLegs.push({
        symbol: order.symbol,
        side: order.side,
        tag: order.tag,
        status: exec.status,
        reason: exec.reason ?? null,
      })
    }
  }

  if (filledEntries.length === 0) {
    return {
      executionState: 'NO_FILLS',
      unhedged: false,
      unmatchedPolicy,
      unwindMinute,
      netUsd: 0,
      sixBpsNetUsd: 0,
      resumedTaf2027NetUsd: 0,
      gapThroughOpenMarkUsd: null,
      plannedNotionalUsd,
      filledGrossNotionalUsd: 0,
      filledNetExposureUsd: 0,
      hedgeCoverageRatio: null,
      filledLegs: [],
      unfilledLegs,
      simultaneousBenchmarkNetUsd,
      executionDriftUsd: simultaneousBenchmarkNetUsd === null ? null : -simultaneousBenchmarkNetUsd,
    }
  }

  const isF1 = orders.some((o) => o.tag.startsWith('F1_'))
  const filledHedge = filledEntries.find((e) => e.order.tag === 'F1_MEGA_HEDGE')
  const filledLongCount = filledEntries.filter((e) => e.order.side === 'LONG').length
  const filledShortCount = filledEntries.filter((e) => e.order.side === 'SHORT').length
  const isHedged = isF1
    ? filledHedge !== undefined &&
      filledEntries.some((e) => e.order.tag !== 'F1_MEGA_HEDGE' && e.order.side !== filledHedge.order.side)
    : filledLongCount > 0 && filledShortCount > 0
  const unhedged = !isHedged
  const isF3W1a = orders.some((o) => o.tag.startsWith('F3_W1A_'))

  const filledLegs: OpeningLegExecutionDetail[] = []
  const allFills: FeeInput[] = []
  const allGapFills: FeeInput[] = []
  let allPriced = true
  let allMissingGapOnly = true
  let anyGapThrough = false
  let anyPartialFill = false
  let filledGrossNotionalUsd = 0
  let filledLongNotionalUsd = 0
  let filledShortNotionalUsd = 0

  for (const { order, execution } of filledEntries) {
    const { fillMinute } = execution
    let horizonMinute: number
    let normalExitReason: OpeningLegExitReason
    if (execution.exitMinute !== undefined) {
      horizonMinute =
        sessionLastMinute === undefined ? execution.exitMinute : Math.min(execution.exitMinute, sessionLastMinute)
      normalExitReason = 'EXPLICIT_EXIT'
    } else if (unhedged && unmatchedPolicy === 'XENON_UNMATCHED_OPENING') {
      const targetUnwind = Math.max(fillMinute, unwindMinute)
      horizonMinute = sessionLastMinute === undefined ? targetUnwind : Math.min(targetUnwind, sessionLastMinute)
      normalExitReason = 'XENON_UNMATCHED_OPENING'
    } else if (!unhedged && isF3W1a && (filledLongCount >= 2 || filledShortCount >= 2)) {
      const targetRebalance = Math.max(fillMinute, 29)
      horizonMinute = sessionLastMinute === undefined ? targetRebalance : Math.min(targetRebalance, sessionLastMinute)
      normalExitReason = 'W1A_REBALANCE_MARK'
    } else {
      const maxHoldEnd = fillMinute + order.maxHoldMinutes - 1
      horizonMinute = sessionLastMinute === undefined ? maxHoldEnd : Math.min(maxHoldEnd, sessionLastMinute)
      normalExitReason = 'MAXIMUM_HOLD'
    }

    const useExplicitExitPrice =
      execution.exitPriceUsd !== undefined &&
      execution.exitMinute !== undefined &&
      execution.exitMinute <= horizonMinute
    const evalResult = evaluateOpeningLeg(order, bars, {
      entryMinute: fillMinute,
      horizonMinute,
      normalExitReason,
      ...(execution.fillPriceUsd === undefined ? {} : { entryPriceUsd: execution.fillPriceUsd }),
      ...(execution.filledQuantityAtoms === undefined ? {} : { filledQuantityAtoms: execution.filledQuantityAtoms }),
      ...(useExplicitExitPrice && execution.exitPriceUsd !== undefined
        ? { exitPriceOverrideUsd: execution.exitPriceUsd }
        : {}),
    })

    if (
      execution.status === 'PARTIALLY_FILLED' &&
      evalResult.filledShares !== null &&
      evalResult.plannedShares !== null &&
      evalResult.plannedShares > 0 &&
      evalResult.filledShares >= evalResult.plannedShares
    ) {
      throw new Error(`PARTIALLY_FILLED execution for ${order.symbol} must have filledShares < plannedShares`)
    }

    const isLegPartial =
      execution.status === 'PARTIALLY_FILLED' ||
      (evalResult.filledShares !== null &&
        evalResult.plannedShares !== null &&
        evalResult.plannedShares > 0 &&
        evalResult.filledShares < evalResult.plannedShares)
    if (isLegPartial) anyPartialFill = true

    const legEntryUsd = evalResult.ok
      ? evalResult.entryUsd
      : evalResult.entryPriceUsd !== null && evalResult.filledShares !== null && evalResult.filledShares > 0
        ? evalResult.entryPriceUsd * evalResult.filledShares
        : null
    if (legEntryUsd !== null) {
      filledGrossNotionalUsd += legEntryUsd
      if (order.side === 'LONG') filledLongNotionalUsd += legEntryUsd
      else filledShortNotionalUsd += legEntryUsd
    }

    const fillRatio =
      evalResult.filledShares !== null && evalResult.plannedShares !== null && evalResult.plannedShares > 0
        ? evalResult.filledShares / evalResult.plannedShares
        : null

    if (evalResult.ok) {
      const legNetUsd = afterCosts(evalResult.fills, sessionDate, executionCostBps)
      allFills.push(...evalResult.fills)
      allGapFills.push(...evalResult.fills)
      filledLegs.push({
        symbol: order.symbol,
        side: order.side,
        tag: order.tag,
        status: execution.status,
        fillMinute: evalResult.entryMinute,
        entryPriceUsd: evalResult.entryPriceUsd,
        filledShares: evalResult.filledShares,
        plannedShares: evalResult.plannedShares,
        fillRatio,
        entryUsd: evalResult.entryUsd,
        exitMinute: evalResult.exitMinute,
        exitPriceUsd: evalResult.exitPriceUsd,
        exitReason: evalResult.exitReason,
        stopped: evalResult.stopped,
        netUsd: legNetUsd,
        netBps: (legNetUsd * 10_000) / evalResult.entryUsd,
        unpricedReason: null,
        gapOpenMarkUsd: null,
      })
    } else {
      allPriced = false
      if (evalResult.reason === 'STOP_LIMIT_GAP_THROUGH') {
        anyGapThrough = true
        if (evalResult.gapFills !== null) allGapFills.push(...evalResult.gapFills)
        else allMissingGapOnly = false
      } else {
        allMissingGapOnly = false
      }
      filledLegs.push({
        symbol: order.symbol,
        side: order.side,
        tag: order.tag,
        status: execution.status,
        fillMinute: evalResult.entryMinute,
        entryPriceUsd: evalResult.entryPriceUsd,
        filledShares: evalResult.filledShares,
        plannedShares: evalResult.plannedShares,
        fillRatio,
        entryUsd: legEntryUsd,
        exitMinute: evalResult.exitMinute,
        exitPriceUsd: evalResult.exitPriceUsd,
        exitReason: null,
        stopped: evalResult.reason === 'STOP_LIMIT_GAP_THROUGH' ? true : null,
        netUsd: null,
        netBps: null,
        unpricedReason: evalResult.reason,
        gapOpenMarkUsd:
          evalResult.gapFills === null ? null : afterCosts(evalResult.gapFills, sessionDate, executionCostBps),
      })
    }
  }

  const executionState: OpeningBasketExecutionState = unhedged
    ? unmatchedPolicy === 'XENON_UNMATCHED_OPENING'
      ? 'ABORTED_HEDGE_UNWOUND'
      : 'STRANDED_UNHEDGED'
    : anyPartialFill
      ? 'PARTIALLY_HEDGED'
      : 'HEDGED_COMPLETE'

  const maxSide = Math.max(filledLongNotionalUsd, filledShortNotionalUsd)
  const minSide = Math.min(filledLongNotionalUsd, filledShortNotionalUsd)
  const hedgeCoverageRatio = maxSide > 0 ? minSide / maxSide : null
  const filledNetExposureUsd = Math.abs(filledLongNotionalUsd - filledShortNotionalUsd)

  const netUsd = allPriced ? afterCosts(allFills, sessionDate, executionCostBps) : null
  const sixBpsNetUsd = allPriced ? afterCosts(allFills, sessionDate, 6) : null
  const resumedTaf2027NetUsd = allPriced ? afterCosts(allFills, resumedTafFeeDate, executionCostBps) : null
  const gapThroughOpenMarkUsd =
    !allPriced && anyGapThrough && allMissingGapOnly && allGapFills.length === filledEntries.length * 2
      ? afterCosts(allGapFills, sessionDate, executionCostBps)
      : null

  return {
    executionState,
    unhedged,
    unmatchedPolicy,
    unwindMinute,
    netUsd,
    sixBpsNetUsd,
    resumedTaf2027NetUsd,
    gapThroughOpenMarkUsd,
    plannedNotionalUsd,
    filledGrossNotionalUsd,
    filledNetExposureUsd,
    hedgeCoverageRatio,
    filledLegs,
    unfilledLegs,
    simultaneousBenchmarkNetUsd,
    executionDriftUsd:
      netUsd !== null && simultaneousBenchmarkNetUsd !== null ? netUsd - simultaneousBenchmarkNetUsd : null,
  }
}
