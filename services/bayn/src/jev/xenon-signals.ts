import { Result, Schema } from 'effect'

import { compareCodePoint } from '../compare'
import { OrderSide, type Fill, type Order } from '../execution/contracts'
import { type BaynFeatureFlags } from '../feature-flags/catalog'
import type { IntradayBar } from '../market-data/intraday/model'
import { compareIntradayInstants } from '../market-data/intraday/time'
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
import { accountTradingDate } from '../time'
import { JevContractError } from './contract'
import type { JevPortfolio } from './portfolio'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import {
  defaultSessionReentryPolicy,
  deriveSessionClosedRoundTrips,
  evaluateSessionReentryGate,
  type SessionClosedRoundTrip,
} from './session-reentry-policy'
import { v52CandidateSymbols } from './v47-equity-policy'
import {
  evaluateV59RollingOpportunityGate,
  retireRollingV59OpportunityGatePolicy,
  strongRollingV59OpportunityGatePolicy,
  type V59RollingOpportunityGatePolicy,
} from './v59-rolling-opportunity-gate'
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
      readonly orders?: readonly Pick<
        Order,
        'symbol' | 'side' | 'parentBrokerOrderId' | 'filledQuantityAtoms' | 'status' | 'observedAt'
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
  readonly rollingOpportunityGate?: {
    readonly completedP2Baskets: number
    readonly policy?: V59RollingOpportunityGatePolicy
  }
  readonly featureFlags?: BaynFeatureFlags
  readonly completedP2Baskets?: number
  readonly priorRollingClusters?: readonly string[]
  readonly sessionClosedRoundTrips?: readonly SessionClosedRoundTrip[]
  readonly sessionFills?: readonly Fill[]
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

type SessionRollingOrder = Pick<
  Order,
  'symbol' | 'side' | 'parentBrokerOrderId' | 'filledQuantityAtoms' | 'status' | 'observedAt'
>

const derivePriorRollingOpeningEventsFromFills = (
  fills: readonly Fill[],
  session: { readonly date: string; readonly openAt: string },
  currentOriginatingMinute: number,
  asOf?: string,
): readonly { readonly symbol: string; readonly minute: number }[] => {
  const openMs = Date.parse(session.openAt)
  const fillsBySymbol = new Map<string, Fill[]>()
  for (const fill of fills) {
    if (fill.quantityAtoms === '0') continue
    if (accountTradingDate(fill.occurredAt) !== session.date) continue
    if (asOf !== undefined && compareIntradayInstants(fill.occurredAt, asOf) >= 0) continue
    const list = fillsBySymbol.get(fill.symbol)
    if (list === undefined) fillsBySymbol.set(fill.symbol, [fill])
    else list.push(fill)
  }
  const events: { readonly symbol: string; readonly minute: number }[] = []
  for (const [symbol, symbolFills] of fillsBySymbol) {
    symbolFills.sort((left, right) => {
      const byTime = compareIntradayInstants(left.occurredAt, right.occurredAt)
      return byTime !== 0 ? byTime : compareCodePoint(left.fillId, right.fillId)
    })
    let positionAtoms = 0n
    for (const fill of symbolFills) {
      const qty = BigInt(fill.quantityAtoms)
      const signedQty = fill.side === OrderSide.Buy ? qty : -qty
      if (positionAtoms === 0n && qty > 0n) {
        const minute = Math.floor((Date.parse(fill.occurredAt) - openMs) / 60_000)
        if (
          Number.isSafeInteger(minute) &&
          minute >= rollingXenonSchedule.firstMinute &&
          minute < currentOriginatingMinute
        ) {
          events.push({ symbol, minute })
        }
      }
      positionAtoms += signedQty
    }
  }
  return events
}

export const countPriorRollingP2Baskets = (input: {
  readonly orders?: readonly SessionRollingOrder[]
  readonly fills?: readonly Fill[]
  readonly session: { readonly date: string; readonly openAt: string }
  readonly currentOriginatingMinute: number
  readonly asOf?: string
}): number => {
  const buckets = new Set<number>()
  const interval = rollingXenonSchedule.intervalMinutes
  if (input.fills !== undefined) {
    for (const event of derivePriorRollingOpeningEventsFromFills(
      input.fills,
      input.session,
      input.currentOriginatingMinute,
      input.asOf,
    )) {
      buckets.add(Math.floor(event.minute / interval))
    }
    return buckets.size
  }
  const openMs = Date.parse(input.session.openAt)
  for (const order of input.orders ?? []) {
    if (order.parentBrokerOrderId !== undefined) continue
    if (BigInt(order.filledQuantityAtoms) <= 0n) continue
    if (accountTradingDate(order.observedAt) !== input.session.date) continue
    if (input.asOf !== undefined && compareIntradayInstants(order.observedAt, input.asOf) >= 0) continue
    const minute = Math.floor((Date.parse(order.observedAt) - openMs) / 60_000)
    if (
      Number.isSafeInteger(minute) &&
      minute >= rollingXenonSchedule.firstMinute &&
      minute < input.currentOriginatingMinute
    ) {
      buckets.add(Math.floor(minute / interval))
    }
  }
  return buckets.size
}

export const priorRollingP2ClustersFromOrders = (input: {
  readonly orders?: readonly SessionRollingOrder[]
  readonly fills?: readonly Fill[]
  readonly session: { readonly date: string; readonly openAt: string }
  readonly currentOriginatingMinute: number
  readonly asOf?: string
}): ReadonlySet<string> => {
  const clusters = new Set<string>()
  const openMs = Date.parse(input.session.openAt)
  if (input.fills !== undefined) {
    for (const event of derivePriorRollingOpeningEventsFromFills(
      input.fills,
      input.session,
      input.currentOriginatingMinute,
      input.asOf,
    )) {
      const cluster = portfolioRiskClusterForSymbol(event.symbol)
      if (cluster !== undefined) clusters.add(cluster)
    }
  }
  for (const order of input.orders ?? []) {
    if (order.parentBrokerOrderId !== undefined) continue
    if (accountTradingDate(order.observedAt) !== input.session.date) continue
    if (input.asOf !== undefined && compareIntradayInstants(order.observedAt, input.asOf) >= 0) continue
    const minute = Math.floor((Date.parse(order.observedAt) - openMs) / 60_000)
    if (
      Number.isSafeInteger(minute) &&
      minute >= rollingXenonSchedule.firstMinute &&
      minute < input.currentOriginatingMinute
    ) {
      const cluster = portfolioRiskClusterForSymbol(order.symbol)
      if (cluster !== undefined) clusters.add(cluster)
    }
  }
  return clusters
}

const evaluateXenonPlan = (
  { snapshot: { manifest, bars }, portfolio, xenonHistory, xenonFilledSymbols = [], protocol }: XenonObservation,
  options?: XenonSignalOptions,
): Result.Result<
  {
    readonly orders: readonly XenonPlannedOrder[]
    readonly fullOriginatingOrders: readonly XenonPlannedOrder[]
    readonly featureContexts: readonly XenonCandidateFeatureContext[]
    readonly rqBps: number | null
    readonly rqBenchmarkAtr10Bps: number | null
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
  if (originatingMinute === null)
    return Result.succeed({
      orders: [],
      fullOriginatingOrders: [],
      featureContexts: [],
      rqBps: null,
      rqBenchmarkAtr10Bps: null,
    })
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

  let bar0ScArray: readonly number[] | null = null
  let orders: readonly XenonPlannedOrder[]
  let fullOriginatingOrders: readonly XenonPlannedOrder[]

  const rollingEntry =
    protocol !== undefined && usesRollingXenon(protocol) && isRollingXenonMinute(originatingMinute, totalMinutes)
  const phaseTwo = rollingEntry || originatingMinute === policy.p2MidEntryMinute
  const signalLookbackStartMinute = phaseTwo ? originatingMinute - rollingXenonSchedule.lookbackMinutes : 0
  const flags = options?.featureFlags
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
    const effectiveRollingGate =
      options?.rollingOpportunityGate ??
      (flags?.xenonRetireRollingEntries === true
        ? {
            completedP2Baskets:
              options?.completedP2Baskets ??
              countPriorRollingP2Baskets({
                ...(portfolio.brokerState.orders === undefined ? {} : { orders: portfolio.brokerState.orders }),
                ...(options?.sessionFills === undefined ? {} : { fills: options.sessionFills }),
                session,
                currentOriginatingMinute: originatingMinute,
                asOf: manifest.rangeEndAt,
              }),
            policy: retireRollingV59OpportunityGatePolicy,
          }
        : flags?.xenonStrongRollingGate === true
          ? {
              completedP2Baskets:
                options?.completedP2Baskets ??
                countPriorRollingP2Baskets({
                  ...(portfolio.brokerState.orders === undefined ? {} : { orders: portfolio.brokerState.orders }),
                  ...(options?.sessionFills === undefined ? {} : { fills: options.sessionFills }),
                  session,
                  currentOriginatingMinute: originatingMinute,
                  asOf: manifest.rangeEndAt,
                }),
              policy: strongRollingV59OpportunityGatePolicy,
            }
          : undefined)
    if (
      rollingEntry &&
      effectiveRollingGate !== undefined &&
      positions.length === 0 &&
      xenonFilledSymbols.length === 0 &&
      fullOriginatingOrders.some((order) => order.action === 'ENTER' && order.tag.startsWith('P2_MID'))
    ) {
      const { rqBps, rqBenchmarkAtr10Bps } = planner.exportSignalMetrics()
      const gateDecision = evaluateV59RollingOpportunityGate(
        {
          completedP2Baskets: effectiveRollingGate.completedP2Baskets,
          rqBps,
          benchmarkAtr10Bps: rqBenchmarkAtr10Bps,
          signalMinute: originatingMinute,
        },
        effectiveRollingGate.policy,
      )
      if (!gateDecision.admitted) {
        fullOriginatingOrders = []
      }
    }
    if (flags?.xenonRollingFirstIntentPerCluster === true && fullOriginatingOrders.length > 0) {
      const occupiedClusters = new Set<string>(options?.priorRollingClusters ?? [])
      for (const cluster of priorRollingP2ClustersFromOrders({
        ...(portfolio.brokerState.orders === undefined ? {} : { orders: portfolio.brokerState.orders }),
        ...(options?.sessionFills === undefined ? {} : { fills: options.sessionFills }),
        session,
        currentOriginatingMinute: originatingMinute,
        asOf: manifest.rangeEndAt,
      })) {
        occupiedClusters.add(cluster)
      }
      for (const filledSymbol of xenonFilledSymbols) {
        const cluster = portfolioRiskClusterForSymbol(filledSymbol)
        if (cluster !== undefined) occupiedClusters.add(cluster)
      }
      const filteredRolling: XenonPlannedOrder[] = []
      for (const order of fullOriginatingOrders) {
        if (order.action !== 'ENTER' || !order.tag.startsWith('P2_MID') || xenonFilledSymbols.includes(order.symbol)) {
          filteredRolling.push(order)
          continue
        }
        const cluster = portfolioRiskClusterForSymbol(order.symbol)
        if (cluster !== undefined && occupiedClusters.has(cluster)) continue
        filteredRolling.push(order)
        if (cluster !== undefined) occupiedClusters.add(cluster)
      }
      fullOriginatingOrders = filteredRolling
    }
    orders = remainingReconciledBasketOrders(fullOriginatingOrders)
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
    }
  }

  if (flags?.xenonSessionReentryGate === true && orders.some((order) => order.action === 'ENTER')) {
    let closedRoundTrips: readonly SessionClosedRoundTrip[]
    if (options?.sessionClosedRoundTrips !== undefined) {
      closedRoundTrips = options.sessionClosedRoundTrips
    } else if (options?.sessionFills !== undefined) {
      const derived = deriveSessionClosedRoundTrips({
        fills: options.sessionFills,
        sessionDate,
        asOf: manifest.rangeEndAt,
      })
      if (Result.isFailure(derived)) {
        return invalid(`Session reentry round-trip derivation failed: ${derived.failure.message}`)
      }
      closedRoundTrips = derived.success
    } else {
      closedRoundTrips = []
    }
    if (closedRoundTrips.length > 0) {
      const admitsOrder = (order: XenonPlannedOrder): boolean => {
        if (order.action !== 'ENTER' || xenonFilledSymbols.includes(order.symbol)) return true
        const symbolTrips = closedRoundTrips.filter((trip) => trip.symbol === order.symbol)
        if (symbolTrips.length === 0) return true
        const useEvaluatedAt = symbolTrips.some((trip) => trip.closedAt !== undefined)
        const useEvaluatedMinute = !useEvaluatedAt && symbolTrips.some((trip) => trip.closedMinute !== undefined)
        return evaluateSessionReentryGate({
          symbol: order.symbol,
          side: order.side,
          ...(useEvaluatedAt ? { evaluatedAt: manifest.rangeEndAt } : {}),
          ...(useEvaluatedMinute ? { evaluatedMinute: minute } : {}),
          closedRoundTrips,
          policy: defaultSessionReentryPolicy,
        }).admitted
      }
      fullOriginatingOrders = fullOriginatingOrders.filter(admitsOrder)
      orders = orders.filter(admitsOrder)
    }
  }

  const signalMetrics = planner.exportSignalMetrics()
  const featureContexts: XenonCandidateFeatureContext[] = []
  if (orders.some((order) => order.action === 'ENTER')) {
    const { mac, atr10Bps: atr, dvol10Usd: dvol, volScale, mktEr, rqBps } = signalMetrics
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
  }

  return Result.succeed({
    orders,
    fullOriginatingOrders,
    featureContexts,
    rqBps: signalMetrics.rqBps,
    rqBenchmarkAtr10Bps: signalMetrics.rqBenchmarkAtr10Bps,
  })
}

export const evaluateXenonPlanWithFullBasket = (
  observation: XenonObservation,
  options?: XenonSignalOptions,
): Result.Result<
  {
    readonly orders: readonly XenonPlannedOrder[]
    readonly fullOriginatingOrders: readonly XenonPlannedOrder[]
    readonly featureContexts: readonly XenonCandidateFeatureContext[]
    readonly rqBps: number | null
    readonly rqBenchmarkAtr10Bps: number | null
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
