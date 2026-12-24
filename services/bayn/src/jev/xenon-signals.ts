import { Result, Schema } from 'effect'

import type { IntradayBar } from '../market-data/intraday/model'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { isContinuousMarket, regularEquitySessions } from '../market-hours'
import { quantityScale } from '../quantity'
import {
  defaultXenonFrozenRankingInputs,
  defaultXenonIntradayCorePolicy as policy,
  rollingXenonSchedule,
  isRollingXenonMinute,
} from '../strategy/xenon-intraday-core/policy'
import { usesRollingXenon } from './protocol-features'
import { usesReconciledXenonBaskets } from './protocol-schema'
import {
  XenonIntradayCorePlanner,
  type XenonOpenPosition,
  type XenonPlannedEnterOrder,
  type XenonPlannedOrder,
  usdToMicros,
} from '../strategy/xenon-intraday-core/signals'
import { JevContractError } from './contract'
import type { JevPortfolio } from './portfolio'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import { v52CandidateSymbols } from './v47-equity-policy'
import { XenonHistorySchema, type XenonHistory } from './xenon-history'

const symbols = v52CandidateSymbols.map((symbol) => {
  const [baseHalfSpreadBps, tobUsd] = defaultXenonFrozenRankingInputs[symbol]
  return { symbol, baseHalfSpreadBps, tobUsd, cluster: portfolioRiskClusterForSymbol(symbol) ?? 'OTHER' } as const
})

type Bar = Pick<IntradayBar, 'symbol' | 'eventAt' | 'open' | 'close' | 'volume' | 'final'>

interface XenonObservation {
  readonly protocol?: Parameters<typeof usesRollingXenon>[0] & Parameters<typeof usesReconciledXenonBaskets>[0]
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

export type XenonGraceMinutes = 0 | 2

export interface XenonSignalOptions {
  readonly graceMinutes?: XenonGraceMinutes
  readonly eligibleF1Hedge?: (order: XenonPlannedEnterOrder) => boolean
}

export interface XenonCandidateFeatureContext {
  readonly order: XenonPlannedEnterOrder
  readonly mac: number | null
  readonly bar0Sc: number | null
  readonly mktEr: number | null
  readonly rqBps: number | null
  readonly rawSignalValue: number
  readonly atr10Bps: number
  readonly volScale: number
  readonly dvol10Usd: number
  readonly tobUsd: number
  readonly stopBps: number
  readonly signalLookbackStartMinute: number
  readonly signalMinute: number
  readonly originatingMinute: number
  readonly originatingBarCloseMicros: bigint
}

const xenonDecisionMinutes = [1, 29, policy.p2MidEntryMinute] as const

export const originatingXenonDecisionMinute = (
  minute: number,
  graceMinutes: XenonGraceMinutes = 0,
  protocol?: XenonObservation['protocol'],
  totalMinutes?: number,
): number | null => {
  if (!Number.isInteger(minute) || minute < 0) return null
  if (totalMinutes !== undefined && minute >= totalMinutes) return null
  if (protocol !== undefined && usesRollingXenon(protocol)) {
    const start = minute - (minute % rollingXenonSchedule.intervalMinutes)
    if (isRollingXenonMinute(start, totalMinutes) && minute - start <= graceMinutes) return start
  }
  const latestP2EntryExclusive =
    totalMinutes === undefined
      ? undefined
      : totalMinutes - policy.hardFlatBeforeCloseMinutes - rollingXenonSchedule.minimumMinutesBeforeFlatten
  for (const decisionMinute of xenonDecisionMinutes) {
    if (
      decisionMinute === policy.p2MidEntryMinute &&
      latestP2EntryExclusive !== undefined &&
      decisionMinute >= latestP2EntryExclusive
    )
      continue
    if (minute >= decisionMinute && minute <= decisionMinute + graceMinutes) return decisionMinute
  }
  return null
}

export const isXenonDecisionOrGraceMinute = (
  minute: number,
  graceMinutes: XenonGraceMinutes = 0,
  protocol?: XenonObservation['protocol'],
  totalMinutes?: number,
): boolean => originatingXenonDecisionMinute(minute, graceMinutes, protocol, totalMinutes) !== null

const medianFinite = (values: readonly number[]): number => {
  const finite: number[] = []
  for (const v of values) {
    if (Number.isFinite(v)) finite.push(v)
  }
  if (finite.length === 0) return Number.NaN
  finite.sort((a, b) => a - b)
  const mid = Math.floor(finite.length / 2)
  const hi = finite[mid]
  if (hi === undefined) return Number.NaN
  if (finite.length % 2 === 1) return hi
  const lo = finite[mid - 1]
  return lo === undefined ? hi : 0.5 * (lo + hi)
}

const meanFinite = (values: readonly number[]): number => {
  let sum = 0
  let count = 0
  for (const v of values) {
    if (Number.isFinite(v)) {
      sum += v
      count += 1
    }
  }
  return count > 0 ? sum / count : Number.NaN
}

const clip = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x))

const computeEns235CumMedBps = (histCloses: readonly (readonly number[])[]): number | null => {
  const vals: number[] = []
  const len = histCloses.length
  for (const k of [2, 3, 5] as const) {
    if (len >= k + 1) {
      const cNow = histCloses[len - 1]
      const cOld = histCloses[len - (k + 1)]
      if (cNow !== undefined && cOld !== undefined && cNow.length === cOld.length) {
        const rets: number[] = []
        for (let i = 0; i < cNow.length; i++) {
          const cn = cNow[i]
          const co = cOld[i]
          if (cn !== undefined && co !== undefined && Number.isFinite(cn) && Number.isFinite(co) && co > 0.0) {
            rets.push((cn / co - 1.0) * 1e4)
          }
        }
        if (rets.length >= 6) {
          const med = medianFinite(rets)
          if (Number.isFinite(med)) vals.push(med)
        }
      }
    }
  }
  return vals.length > 0 ? meanFinite(vals) : null
}

const computeAtr10Bps = (histRanges: readonly (readonly number[])[], nSym: number): number[] => {
  if (histRanges.length > 0) {
    const tail = histRanges.slice(-policy.atrLookbackSessions)
    const firstLen = tail[0]?.length ?? 0
    if (firstLen === nSym) {
      const out = Array.from({ length: nSym }, (): number => 240.0)
      for (let si = 0; si < nSym; si++) {
        const col: number[] = []
        for (const row of tail) {
          const v = row[si]
          if (v !== undefined && Number.isFinite(v)) col.push(v)
        }
        const med = medianFinite(col)
        out[si] = Number.isFinite(med) && med > 20.0 ? med : 240.0
      }
      return out
    }
  }
  return Array.from({ length: nSym }, (): number => 240.0)
}

const computeDvol10Usd = (histDvols: readonly (readonly number[])[], nSym: number): number[] => {
  if (histDvols.length > 0) {
    const tail = histDvols.slice(-policy.dvolLookbackSessions)
    const firstLen = tail[0]?.length ?? 0
    if (firstLen === nSym) {
      const out = Array.from({ length: nSym }, (): number => 0.0)
      for (let si = 0; si < nSym; si++) {
        const col: number[] = []
        for (const row of tail) {
          const v = row[si]
          if (v !== undefined && Number.isFinite(v)) col.push(v)
        }
        const med = medianFinite(col)
        out[si] = Number.isFinite(med) && med > 0.0 ? med : 0.0
      }
      return out
    }
  }
  return Array.from({ length: nSym }, (): number => 0.0)
}

const computeVolScale = (atr: readonly number[]): number => {
  const mktVol = medianFinite(atr)
  if (Number.isFinite(mktVol) && mktVol > 40.0) {
    return clip(policy.volTargetBps / mktVol, policy.volScaleMin, policy.volScaleMax)
  }
  return 1.0
}

const computeMktEr = (
  o0: readonly (number | null)[],
  closes0to29: readonly (readonly (number | null)[])[],
  val0: readonly boolean[],
  val29: readonly boolean[],
): number | null => {
  const ers: number[] = []
  for (let i = 0; i < symbols.length; i++) {
    const rowRaw = closes0to29[i]
    const oi = o0[i]
    if (rowRaw === undefined || rowRaw.length < 30) continue
    const row = rowRaw.slice(0, 30).map((v) => (v !== null && v !== undefined && Number.isFinite(v) ? v : Number.NaN))
    if (
      val0[i] === true &&
      val29[i] === true &&
      oi !== null &&
      oi !== undefined &&
      Number.isFinite(oi) &&
      oi > 0.0 &&
      row.every((v) => Number.isFinite(v))
    ) {
      const cFirst = row[0] ?? 0
      const cLast = row[29] ?? 0
      let path = Math.abs(cFirst - oi) + 1e-6
      for (let t = 1; t < 30; t++) {
        path += Math.abs((row[t] ?? 0) - (row[t - 1] ?? 0))
      }
      ers.push((cLast - oi) / path)
    }
  }
  if (ers.length === 0) return null
  const mktEr = meanFinite(ers)
  return Number.isFinite(mktEr) ? mktEr : null
}

const computeP2RqBps = (
  cm: readonly (number | null)[],
  vm: readonly number[],
  valM: readonly boolean[],
  c150: readonly (number | null)[],
  val150: readonly boolean[],
  dvol: readonly number[],
): number => {
  const etfs: { readonly si: number; readonly sym: string; readonly histDv: number }[] = []
  for (let si = 0; si < symbols.length; si++) {
    const meta = symbols[si]
    if (meta === undefined || meta.cluster !== 'BROAD_INDEX') continue
    if (valM[si] !== true) continue
    const px = cm[si]
    if (px === null || px === undefined || !Number.isFinite(px) || px <= 0.0) continue
    const vol = vm[si]
    const barDv = vol !== undefined && Number.isFinite(vol) ? px * Math.max(vol, 0.0) : 0.0
    const dv = dvol[si] ?? 0.0
    const histDv = dv > 0.0 ? dv : barDv
    etfs.push({ si, sym: meta.symbol, histDv })
  }
  etfs.sort((a, b) => {
    if (b.histDv !== a.histDv) return b.histDv - a.histDv
    return b.sym > a.sym ? 1 : b.sym < a.sym ? -1 : 0
  })

  const topEtf = etfs[0]
  if (topEtf !== undefined) {
    const qi = topEtf.si
    const c150Q = c150[qi]
    const cmQ = cm[qi]
    if (
      val150[qi] === true &&
      c150Q !== null &&
      c150Q !== undefined &&
      cmQ !== null &&
      cmQ !== undefined &&
      Number.isFinite(c150Q) &&
      c150Q > 0.0 &&
      Number.isFinite(cmQ)
    ) {
      return (cmQ / c150Q - 1.0) * 1e4
    }
  }
  const rets: number[] = []
  for (let i = 0; i < symbols.length; i++) {
    const a = c150[i]
    const b = cm[i]
    if (
      val150[i] === true &&
      valM[i] === true &&
      a !== null &&
      a !== undefined &&
      b !== null &&
      b !== undefined &&
      Number.isFinite(a) &&
      Number.isFinite(b) &&
      a > 0.0
    ) {
      rets.push((b / a - 1.0) * 1e4)
    }
  }
  const med = medianFinite(rets)
  return Number.isFinite(med) ? med : 0.0
}

const rawSignalValueForOrder = (
  tag: string,
  features: {
    readonly mac: number | null
    readonly bar0Sc: number | null
    readonly mktEr: number | null
    readonly rqBps: number | null
  },
): number => {
  if (tag.startsWith('F1_')) return features.mac ?? 0
  if (tag.startsWith('F3_W1A_')) return features.bar0Sc ?? 0
  if (tag === 'F3_W1B_ETF') return features.mktEr ?? 0
  return features.rqBps ?? 0
}

const symbolIndexByName = new Map<string, number>(symbols.map(({ symbol }, index) => [symbol, index]))

const evaluateXenonPlan = (
  { snapshot: { manifest, bars }, portfolio, xenonHistory, xenonFilledSymbols = [], protocol }: XenonObservation,
  options?: XenonSignalOptions,
): Result.Result<
  {
    readonly orders: readonly XenonPlannedOrder[]
    readonly fullOriginatingOrders: readonly XenonPlannedOrder[]
    readonly featureContexts: readonly XenonCandidateFeatureContext[]
  },
  JevContractError
> => {
  const graceMinutes: XenonGraceMinutes = options?.graceMinutes ?? 0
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
  const originatingMinute = originatingXenonDecisionMinute(minute, graceMinutes, protocol, totalMinutes)
  if (originatingMinute === null) return Result.succeed({ orders: [], fullOriginatingOrders: [], featureContexts: [] })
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
  const remainingReconciledBasketOrders = (orders: readonly XenonPlannedOrder[]): readonly XenonPlannedOrder[] => {
    const reconciled =
      positions.length === xenonFilledSymbols.length &&
      positions.every(
        (position) =>
          xenonFilledSymbols.includes(position.symbol) &&
          orders.some(
            (order) => order.action === 'ENTER' && order.symbol === position.symbol && order.side === position.side,
          ),
      )
    return reconciled ? orders.filter((order) => !xenonFilledSymbols.includes(order.symbol)) : []
  }

  const mac = computeEns235CumMedBps(histCloses)
  const atr = computeAtr10Bps(histRanges, symbols.length)
  const dvol = computeDvol10Usd(histDvols, symbols.length)
  const volScale = computeVolScale(atr)
  let bar0ScArray: readonly number[] | null = null
  let mktEr: number | null = null
  let rqBps: number | null = null
  let orders: readonly XenonPlannedOrder[]
  let fullOriginatingOrders: readonly XenonPlannedOrder[]

  const rollingEntry = protocol !== undefined && usesRollingXenon(protocol) && isRollingXenonMinute(originatingMinute)
  const phaseTwo = rollingEntry || originatingMinute === policy.p2MidEntryMinute
  const signalLookbackStartMinute = phaseTwo ? originatingMinute - rollingXenonSchedule.lookbackMinutes : 0
  if (phaseTwo) {
    const p2Current = current(originatingMinute)
    const c150 = closes(signalLookbackStartMinute)
    const val150 = valid(signalLookbackStartMinute)
    fullOriginatingOrders = planner.onBar(originatingMinute, {
      ...p2Current,
      positions: [],
      c150,
      val150,
      rollingEntry,
    })
    orders = remainingReconciledBasketOrders(fullOriginatingOrders)
    rqBps = computeP2RqBps(p2Current.cm, p2Current.vm, p2Current.valM, c150, val150, dvol)
  } else {
    const opening = {
      o0: rows.map((row) => row.get(0)?.open ?? null),
      c0: closes(0),
      val0: valid(0),
    }
    planner.onBar(0, { ...opening, totalMinutes, positions: [] })
    const first = planner.onBar(1, {
      ...opening,
      ...current(1),
      positions: [],
      ...(originatingMinute === 1 && options?.eligibleF1Hedge !== undefined
        ? { eligibleF1Hedge: options.eligibleF1Hedge }
        : {}),
    })
    bar0ScArray = planner.exportSessionState().bar0Sc
    if (originatingMinute === 1) {
      fullOriginatingOrders = first
      orders = remainingReconciledBasketOrders(first)
      if (protocol !== undefined && usesReconciledXenonBaskets(protocol) && graceMinutes > 0) {
        // Only one order can be submitted per decision. The last tick can complete a pair but cannot start one.
        const lastTick = minute === originatingMinute + graceMinutes
        if (first.some((order) => order.tag.startsWith('F3_W1A_'))) {
          const imbalance = positions.reduce((net, position) => net + (position.side === 'LONG' ? 1 : -1), 0)
          if (imbalance !== 0) {
            const missingSide = imbalance > 0 ? 'SHORT' : 'LONG'
            orders = orders.filter((order) => order.action === 'ENTER' && order.side === missingSide)
          } else if (lastTick) orders = []
        } else if (first.some((order) => order.tag.startsWith('F1_'))) {
          const hedgeOrder = first.find((order) => order.action === 'ENTER' && order.tag === 'F1_MEGA_HEDGE')
          const hedgeHeld = hedgeOrder !== undefined && positions.some((p) => p.symbol === hedgeOrder.symbol)
          const dirHeld = first.some(
            (order) =>
              order.action === 'ENTER' &&
              order.tag !== 'F1_MEGA_HEDGE' &&
              positions.some((p) => p.symbol === order.symbol),
          )
          if (positions.length === 0 && lastTick) orders = []
          else if (dirHeld && !hedgeHeld)
            orders = orders.filter((order) => order.action === 'ENTER' && order.tag === 'F1_MEGA_HEDGE')
        } else if (positions.length === 0 && lastTick) orders = []
      }
    } else {
      const closes0to29 = rows.map((row) => {
        let previous: number | null = null
        return Array.from({ length: 30 }, (_, index) => {
          previous = row.get(index)?.close ?? previous
          return previous
        })
      })
      const cur29 = current(29)
      if (graceMinutes === 0 && xenonFilledSymbols.length === 0) {
        fullOriginatingOrders = planner.onBar(29, { ...opening, ...cur29, positions, closes0to29 })
        orders = fullOriginatingOrders
      } else {
        const filledSet = new Set(xenonFilledSymbols)
        if (filledSet.size !== xenonFilledSymbols.length) {
          fullOriginatingOrders = []
          orders = []
        } else {
          const filledPositions = positions.filter((p) => filledSet.has(p.symbol))
          const preWindowPositions = positions.filter((p) => !filledSet.has(p.symbol))
          const hasUnattributedEtf = preWindowPositions.some(
            (p) => portfolioRiskClusterForSymbol(p.symbol) === 'BROAD_INDEX',
          )
          if (filledPositions.length !== filledSet.size || hasUnattributedEtf) {
            fullOriginatingOrders = []
            orders = []
          } else {
            const planned = planner.onBar(29, { ...opening, ...cur29, positions: preWindowPositions, closes0to29 })
            const reconciled = filledPositions.every((position) =>
              planned.some(
                (order) => order.action === 'ENTER' && order.symbol === position.symbol && order.side === position.side,
              ),
            )
            fullOriginatingOrders = reconciled ? planned : []
            orders = reconciled
              ? planned.filter((order) => order.action === 'EXIT' || !filledSet.has(order.symbol))
              : []
          }
        }
      }
      mktEr = computeMktEr(opening.o0, closes0to29, opening.val0, cur29.valM)
    }
  }

  const featureContexts: XenonCandidateFeatureContext[] = []
  for (const order of orders) {
    if (order.action !== 'ENTER') continue
    const symbolIndex = symbolIndexByName.get(order.symbol)
    const meta = symbolIndex === undefined ? undefined : symbols[symbolIndex]
    const originatingBar = bySymbol.get(order.symbol)?.get(originatingMinute)
    if (symbolIndex === undefined || meta === undefined || originatingBar === undefined) {
      return invalid(`Missing Xenon originating bar context for ${order.symbol}`)
    }
    const bar0ScRaw = bar0ScArray?.[symbolIndex]
    const bar0Sc = bar0ScRaw !== undefined && Number.isFinite(bar0ScRaw) ? bar0ScRaw : null
    featureContexts.push({
      order,
      mac,
      bar0Sc,
      mktEr,
      rqBps,
      rawSignalValue: rawSignalValueForOrder(order.tag, { mac, bar0Sc, mktEr, rqBps }),
      atr10Bps: atr[symbolIndex] ?? 240.0,
      volScale,
      dvol10Usd: dvol[symbolIndex] ?? 0.0,
      tobUsd: meta.tobUsd,
      stopBps: order.bracketMicros.stopDistanceBps,
      signalLookbackStartMinute,
      signalMinute: minute,
      originatingMinute,
      originatingBarCloseMicros: usdToMicros(originatingBar.close),
    })
  }

  return Result.succeed({ orders, fullOriginatingOrders, featureContexts })
}

export const evaluateXenonPlanWithFullBasket = (
  observation: XenonObservation,
  options?: XenonSignalOptions,
): Result.Result<
  {
    readonly orders: readonly XenonPlannedOrder[]
    readonly fullOriginatingOrders: readonly XenonPlannedOrder[]
    readonly featureContexts: readonly XenonCandidateFeatureContext[]
  },
  JevContractError
> => evaluateXenonPlan(observation, options)

export const xenonOrders = (
  observation: XenonObservation,
  options?: XenonSignalOptions,
): Result.Result<readonly XenonPlannedOrder[], JevContractError> =>
  evaluateXenonPlan(observation, options).pipe(Result.map(({ orders }) => orders))

export const xenonEntryOrders = (
  observation: XenonObservation,
  options?: XenonSignalOptions,
): Result.Result<readonly XenonPlannedEnterOrder[], JevContractError> =>
  xenonOrders(observation, options).pipe(
    Result.map((orders) => orders.filter((order): order is XenonPlannedEnterOrder => order.action === 'ENTER')),
  )

export const xenonEntryOrdersWithFeatures = (
  observation: XenonObservation,
  options?: XenonSignalOptions,
): Result.Result<readonly XenonCandidateFeatureContext[], JevContractError> =>
  evaluateXenonPlan(observation, options).pipe(Result.map(({ featureContexts }) => featureContexts))
