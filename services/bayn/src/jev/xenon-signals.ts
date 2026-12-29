import type { BaynFeatureFlags } from '../feature-flags/catalog'
import { Result, Schema } from 'effect'

import { BrokerEnvironment } from '../broker/identity'
import { compareCodePoint } from '../compare'
import { OrderSide, type Fill, type Order } from '../execution/contracts'
import type { IntradayBar, IntradayQuote } from '../market-data/intraday/model'
import { compareIntradayInstants } from '../market-data/intraday/time'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { isContinuousMarket, regularEquitySessions } from '../market-hours'
import { quantityScale } from '../quantity'
import {
  defaultXenonFrozenRankingInputs,
  defaultXenonIntradayCorePolicy as policy,
  rollingXenonSchedule,
  isRollingXenonMinute,
  XENON_BASE_RISK_MULTIPLIER,
  type XenonRiskMultiplier,
} from '../strategy/xenon-intraday-core/policy'
import { accountTradingDate, parseUtcMillis } from '../time'
import { isJevProtocolV60, usesRollingXenon } from './protocol-features'
import { resolveXenonRiskScaleSelection, usesReconciledXenonBaskets } from './protocol-schema'
import {
  XenonIntradayCorePlanner,
  type XenonObservedBarWindowStats,
  type XenonObservedQuote,
  type XenonOpenPosition,
  type XenonPlannedEnterOrder,
  type XenonPlannedOrder,
  usdToMicros,
} from '../strategy/xenon-intraday-core/signals'
import { JevContractError } from './contract'
import type { JevPortfolio } from './portfolio'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import {
  defaultSessionReentryPolicy,
  evaluateSessionReentryGate,
  isXenonSessionReentryGateEnabled,
  isXenonSessionReentryGateProtocol,
  resolveCausalSessionClosedRoundTrips,
  type SessionClosedRoundTrip,
  type SessionReentryError,
  type SessionReentryFeeModel,
} from './session-reentry-policy'
import { v52CandidateSymbols } from './v47-equity-policy'
import {
  evaluateV59RollingOpportunityGate,
  strongRollingV59OpportunityGatePolicy,
} from './v59-rolling-opportunity-gate'
import { XenonHistorySchema, type XenonHistory } from './xenon-history'
import { isPaperRollingXenonProtocol } from './xenon-rolling-flags'

const symbols = v52CandidateSymbols.map((symbol) => {
  const [baseHalfSpreadBps, tobUsd] = defaultXenonFrozenRankingInputs[symbol]
  return { symbol, baseHalfSpreadBps, tobUsd, cluster: portfolioRiskClusterForSymbol(symbol) ?? 'OTHER' } as const
})

type Bar = Pick<IntradayBar, 'symbol' | 'eventAt' | 'open' | 'close' | 'volume' | 'final'>
type ObservedSnapshotQuote = Pick<IntradayQuote, 'bidPrice' | 'bidSize' | 'askPrice' | 'askSize' | 'eventAt'> &
  Partial<Pick<IntradayQuote, 'symbol' | 'ingestedAt'>>

interface XenonObservation {
  readonly protocol?: Parameters<typeof usesRollingXenon>[0] &
    Parameters<typeof usesReconciledXenonBaskets>[0] & {
      readonly executionModel?: SessionReentryFeeModel
    }
  readonly snapshot: {
    readonly manifest: Pick<
      StrategyMarketSnapshot['manifest'],
      'calendar' | 'sessionDate' | 'rangeStartAt' | 'rangeEndAt'
    > & {
      readonly observedAt?: StrategyMarketSnapshot['manifest']['observedAt']
      readonly maximumQuoteAgeMs?: StrategyMarketSnapshot['manifest']['maximumQuoteAgeMs']
      readonly candidateExclusions?: StrategyMarketSnapshot['manifest']['candidateExclusions']
    }
    readonly bars: readonly Bar[]
    readonly latestQuotes?: Readonly<Record<string, ObservedSnapshotQuote>>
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
        | 'brokerOrderId'
        | 'clientOrderId'
        | 'intentId'
        | 'accountId'
        | 'symbol'
        | 'side'
        | 'parentBrokerOrderId'
        | 'filledQuantityAtoms'
      >[]
    }
  }
  readonly xenonHistory?: XenonHistory
  readonly xenonFilledSymbols?: readonly string[]
}

const validHistory = Schema.is(XenonHistorySchema)
const invalid = (message: string) => Result.fail(new JevContractError({ message }))

export type XenonGraceMinutes = 0 | 2

export const effectiveXenonRiskMultiplier = (
  protocol: Parameters<typeof resolveXenonRiskScaleSelection>[0] | undefined,
  featureFlags: BaynFeatureFlags | undefined,
  environment?: BrokerEnvironment,
): XenonRiskMultiplier =>
  protocol === undefined || (environment !== undefined && environment !== BrokerEnvironment.Sandbox)
    ? XENON_BASE_RISK_MULTIPLIER
    : resolveXenonRiskScaleSelection(protocol, featureFlags?.xenonTripleRisk).targetScaleFactor

export type XenonSignalFeatureFlags = BaynFeatureFlags & {
  readonly xenonObservedRanking?: boolean | undefined
}

export const isV60PaperObservedRankingProtocol = (protocol: { readonly schemaVersion: string } | undefined): boolean =>
  protocol !== undefined && isJevProtocolV60(protocol) && isPaperRollingXenonProtocol(protocol)

export interface XenonSignalOptions {
  readonly graceMinutes?: XenonGraceMinutes
  readonly featureFlags?: XenonSignalFeatureFlags
  readonly sessionClosedRoundTrips?: readonly SessionClosedRoundTrip[]
  readonly sessionClosedRoundTripsError?: SessionReentryError
  readonly sessionFills?: readonly Fill[]
  readonly eligibleF1Hedge?: (order: XenonPlannedEnterOrder) => boolean
  readonly eligibleCandidate?: (symbol: string) => boolean
}

export interface XenonCandidateFeatureContext {
  readonly observedRanking?: true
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
  | 'brokerOrderId'
  | 'clientOrderId'
  | 'intentId'
  | 'accountId'
  | 'symbol'
  | 'side'
  | 'parentBrokerOrderId'
  | 'filledQuantityAtoms'
>

const parseFillAtoms = (value: string): bigint | null => {
  if (!/^(?:0|[1-9][0-9]*)$/.test(value)) return null
  try {
    return BigInt(value)
  } catch {
    return null
  }
}

/**
 * Counts prior rolling P2 entry baskets strictly before `asOf` from reconciled session fills.
 * Never falls back to polling-time `order.observedAt`. Excludes opening entries (`< firstMinute`),
 * closing exits, child protective orders (`parentBrokerOrderId !== undefined`), zero-fill orders,
 * prior-day fills, and fills at or after `asOf`.
 */
export const countPriorRollingP2Baskets = (input: {
  readonly fills: readonly Fill[]
  readonly orders?: readonly SessionRollingOrder[]
  readonly session: { readonly date: string; readonly openAt: string }
  readonly currentOriginatingMinute: number
  readonly asOf: string
}): Result.Result<number, JevContractError> => {
  const openMs = parseUtcMillis(input.session.openAt)
  const asOfMs = parseUtcMillis(input.asOf)
  if (openMs === undefined || asOfMs === undefined) {
    return invalid('Invalid session open or cutoff timestamp for rolling P2 basket count')
  }
  const ordersById = new Map<string, SessionRollingOrder>()
  for (const order of input.orders ?? []) {
    if (ordersById.has(order.brokerOrderId)) {
      return invalid(`Duplicate brokerOrderId in rolling P2 basket count: ${order.brokerOrderId}`)
    }
    ordersById.set(order.brokerOrderId, order)
  }

  const seenFillIds = new Set<string>()
  const fillsBySymbol = new Map<string, Fill[]>()
  for (const fill of input.fills) {
    if (seenFillIds.has(fill.fillId)) {
      return invalid(`Duplicate fillId in rolling P2 basket count: ${fill.fillId}`)
    }
    seenFillIds.add(fill.fillId)
    const qty = parseFillAtoms(fill.quantityAtoms)
    if (qty === null) {
      return invalid(`Invalid quantityAtoms in rolling P2 basket count for fillId: ${fill.fillId}`)
    }
    if (qty === 0n) continue
    if (accountTradingDate(fill.occurredAt) !== input.session.date) continue
    if (compareIntradayInstants(fill.occurredAt, input.asOf) >= 0) continue

    const order = ordersById.get(fill.brokerOrderId)
    if (
      order !== undefined &&
      (order.clientOrderId !== fill.clientOrderId ||
        order.intentId !== fill.intentId ||
        order.accountId !== fill.accountId ||
        order.symbol !== fill.symbol ||
        order.side !== fill.side)
    ) {
      return invalid(`Session fill identity mismatch against order: ${fill.brokerOrderId}`)
    }

    const list = fillsBySymbol.get(fill.symbol)
    if (list === undefined) fillsBySymbol.set(fill.symbol, [fill])
    else list.push(fill)
  }

  const interval = rollingXenonSchedule.intervalMinutes
  const buckets = new Set<number>()
  for (const [symbol, symbolFills] of fillsBySymbol) {
    symbolFills.sort((left, right) => {
      const byTime = compareIntradayInstants(left.occurredAt, right.occurredAt)
      return byTime !== 0 ? byTime : compareCodePoint(left.fillId, right.fillId)
    })
    let positionAtoms = 0n
    for (const fill of symbolFills) {
      const qty = parseFillAtoms(fill.quantityAtoms)!
      const signedQty = fill.side === OrderSide.Buy ? qty : -qty
      const order = ordersById.get(fill.brokerOrderId)
      const isChildExit = order?.parentBrokerOrderId !== undefined
      if (isChildExit) {
        if (positionAtoms !== 0n) {
          const nextPosition = positionAtoms + signedQty
          if ((positionAtoms > 0n && nextPosition < 0n) || (positionAtoms < 0n && nextPosition > 0n)) {
            return invalid(`Child exit fill flips position across zero for ${symbol} at fillId: ${fill.fillId}`)
          }
          positionAtoms = nextPosition
        }
        continue
      }
      if (positionAtoms === 0n) {
        const fillMs = parseUtcMillis(fill.occurredAt)
        if (fillMs === undefined) {
          return invalid(`Invalid fill occurredAt timestamp for fillId: ${fill.fillId}`)
        }
        const fillMinute = Math.floor((fillMs - openMs) / 60_000)
        if (Number.isSafeInteger(fillMinute) && fillMinute >= rollingXenonSchedule.firstMinute) {
          buckets.add(Math.floor(fillMinute / interval))
        }
        positionAtoms = signedQty
      } else {
        const nextPosition = positionAtoms + signedQty
        if ((positionAtoms > 0n && nextPosition < 0n) || (positionAtoms < 0n && nextPosition > 0n)) {
          return invalid(`Session fill flips position across zero for ${symbol} at fillId: ${fill.fillId}`)
        }
        positionAtoms = nextPosition
      }
    }
  }
  return Result.succeed(buckets.size)
}

const extractObservedQuote = (
  symbol: string,
  quote: ObservedSnapshotQuote | undefined,
  cutoffMs: number,
  maximumQuoteAgeMs: number | undefined,
  excluded: boolean,
): XenonObservedQuote | null => {
  if (excluded || quote === undefined) return null
  if (quote.symbol !== undefined && quote.symbol !== symbol) return null
  const { bidPrice, askPrice, bidSize, askSize } = quote
  if (
    !Number.isFinite(bidPrice) ||
    bidPrice <= 0 ||
    !Number.isFinite(askPrice) ||
    askPrice < bidPrice ||
    !Number.isFinite(bidSize) ||
    bidSize <= 0 ||
    !Number.isFinite(askSize) ||
    askSize <= 0
  ) {
    return null
  }
  const eventMs = parseUtcMillis(quote.eventAt)
  if (eventMs === undefined || eventMs > cutoffMs) return null
  if (quote.ingestedAt !== undefined) {
    const ingestedMs = parseUtcMillis(quote.ingestedAt)
    if (ingestedMs === undefined || ingestedMs > cutoffMs) return null
  }
  if (maximumQuoteAgeMs !== undefined && maximumQuoteAgeMs > 0 && cutoffMs - eventMs > maximumQuoteAgeMs) {
    return null
  }
  const midPrice = 0.5 * (bidPrice + askPrice)
  if (!Number.isFinite(midPrice) || midPrice <= 0) return null
  return {
    bidPrice,
    askPrice,
    midPrice,
    spreadBps: ((askPrice - bidPrice) / midPrice) * 10_000,
    bidNotionalUsd: bidPrice * bidSize,
    askNotionalUsd: askPrice * askSize,
  }
}

const extractObservedWindowStats = (
  byMinute: ReadonlyMap<number, Bar>,
  startMinute: number,
  endMinute: number,
): XenonObservedBarWindowStats | null => {
  let dollarVolumeUsd = 0
  let totalVolume = 0
  const closesInWindow: number[] = []
  for (let t = startMinute; t <= endMinute; t++) {
    const bar = byMinute.get(t)
    if (bar === undefined) continue
    if (!Number.isFinite(bar.close) || bar.close <= 0) continue
    const vol = Number.isFinite(bar.volume) && bar.volume > 0 ? bar.volume : 0
    dollarVolumeUsd += bar.close * vol
    totalVolume += vol
    closesInWindow.push(bar.close)
  }
  const endBar = byMinute.get(endMinute)
  let retRecentBps: number | null = null
  if (endBar !== undefined && Number.isFinite(endBar.close) && endBar.close > 0) {
    const preferred = byMinute.get(endMinute - 5)
    let refBar: Bar | undefined =
      preferred !== undefined && Number.isFinite(preferred.close) && preferred.close > 0 ? preferred : undefined
    if (refBar === undefined) {
      for (let t = endMinute - 1; t >= Math.max(startMinute, endMinute - 10); t--) {
        const candidate = byMinute.get(t)
        if (candidate !== undefined && Number.isFinite(candidate.close) && candidate.close > 0) {
          refBar = candidate
          break
        }
      }
    }
    if (refBar !== undefined) {
      retRecentBps = (endBar.close / refBar.close - 1) * 10_000
    }
  }
  let pathEfficiency: number | null = null
  if (closesInWindow.length >= 3) {
    const first = closesInWindow[0]
    const last = closesInWindow[closesInWindow.length - 1]
    if (first !== undefined && last !== undefined) {
      let path = 0
      for (let i = 1; i < closesInWindow.length; i++) {
        const curr = closesInWindow[i]
        const prev = closesInWindow[i - 1]
        if (curr !== undefined && prev !== undefined) {
          path += Math.abs(curr - prev)
        }
      }
      pathEfficiency = path > 0 ? Math.abs(last - first) / path : 0
    }
  }
  return {
    retRecentBps,
    windowVwap: totalVolume > 0 ? dollarVolumeUsd / totalVolume : null,
    windowDollarVolumeUsd: dollarVolumeUsd,
    pathEfficiency,
  }
}

const evaluateXenonPlan = (
  {
    snapshot: { manifest, bars, latestQuotes },
    portfolio,
    xenonHistory,
    xenonFilledSymbols = [],
    protocol,
  }: XenonObservation,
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
  const riskMultiplier = effectiveXenonRiskMultiplier(protocol, options?.featureFlags)
  const planner = new XenonIntradayCorePlanner(policy, { riskMultiplier })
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
  const paperRollingFlags = isPaperRollingXenonProtocol(protocol) ? options?.featureFlags : undefined
  const phaseTwo = rollingEntry || originatingMinute === policy.p2MidEntryMinute
  const observedRankingActive =
    phaseTwo && isV60PaperObservedRankingProtocol(protocol) && options?.featureFlags?.xenonObservedRanking === true
  const signalLookbackStartMinute = phaseTwo ? originatingMinute - rollingXenonSchedule.lookbackMinutes : 0
  const hasEligibilityFilter = options?.eligibleCandidate !== undefined || options?.eligibleF1Hedge !== undefined
  const pinnedSymbols =
    (hasEligibilityFilter || observedRankingActive) && xenonFilledSymbols.length > 0
      ? new Set(xenonFilledSymbols)
      : undefined
  const executionEligibility =
    options?.eligibleCandidate === undefined && pinnedSymbols === undefined
      ? {}
      : {
          ...(options?.eligibleCandidate === undefined ? {} : { eligibleCandidate: options.eligibleCandidate }),
          ...(pinnedSymbols === undefined ? {} : { pinnedSymbols }),
        }
  let observedQuotes: readonly (XenonObservedQuote | null)[] | undefined
  if (phaseTwo) {
    let observedRankingInput:
      | {
          readonly quotes: readonly (XenonObservedQuote | null)[]
          readonly windowStats: readonly (XenonObservedBarWindowStats | null)[]
        }
      | undefined
    if (observedRankingActive) {
      const cutoffAt = manifest.observedAt ?? manifest.rangeEndAt
      const cutoffMs = parseUtcMillis(cutoffAt)
      if (cutoffMs === undefined) {
        return invalid('Invalid cutoff timestamp for Xenon observed ranking')
      }
      const excludedSymbols = new Set((manifest.candidateExclusions ?? []).map((entry) => entry.symbol))
      const quotes = symbols.map(({ symbol }) =>
        extractObservedQuote(
          symbol,
          latestQuotes?.[symbol],
          cutoffMs,
          manifest.maximumQuoteAgeMs,
          excludedSymbols.has(symbol),
        ),
      )
      const windowStats = symbols.map(({ symbol }) => {
        const symbolBars = bySymbol.get(symbol)
        return symbolBars === undefined
          ? null
          : extractObservedWindowStats(symbolBars, signalLookbackStartMinute, originatingMinute)
      })
      observedQuotes = quotes
      observedRankingInput = { quotes, windowStats }
    }
    const p2Current = current(originatingMinute)
    const c150 = closes(signalLookbackStartMinute)
    const val150 = valid(signalLookbackStartMinute)
    fullOriginatingOrders = planner.onBar(originatingMinute, {
      ...p2Current,
      positions: [],
      c150,
      val150,
      rollingEntry,
      ...(observedRankingInput === undefined ? {} : { observedRanking: observedRankingInput }),
      ...executionEligibility,
    })
    if (rollingEntry && paperRollingFlags?.xenonRetireRollingEntries === true) {
      fullOriginatingOrders = fullOriginatingOrders.filter(
        (order) => !(order.action === 'ENTER' && order.tag.startsWith('P2_MID')),
      )
    } else if (
      rollingEntry &&
      positions.length === 0 &&
      xenonFilledSymbols.length === 0 &&
      fullOriginatingOrders.some((order) => order.action === 'ENTER' && order.tag.startsWith('P2_MID'))
    ) {
      if (paperRollingFlags?.xenonStrongRollingGate === true) {
        let completedP2Baskets: number
        if (options?.sessionFills !== undefined) {
          const counted = countPriorRollingP2Baskets({
            fills: options.sessionFills,
            ...(portfolio.brokerState.orders === undefined ? {} : { orders: portfolio.brokerState.orders }),
            session,
            currentOriginatingMinute: originatingMinute,
            asOf: manifest.rangeEndAt,
          })
          if (Result.isFailure(counted)) {
            return invalid(counted.failure.message)
          }
          completedP2Baskets = counted.success
        } else if (
          (portfolio.brokerState.orders ?? []).some((order) => {
            const filled = parseFillAtoms(order.filledQuantityAtoms)
            return filled === null || filled > 0n
          })
        ) {
          return invalid(
            'xenonStrongRollingGate requires verified session fills when reconciled broker orders contain fills',
          )
        } else {
          completedP2Baskets = 0
        }
        const { rqBps, rqBenchmarkAtr10Bps } = planner.exportSignalMetrics()
        const gateDecision = evaluateV59RollingOpportunityGate(
          {
            completedP2Baskets,
            rqBps,
            benchmarkAtr10Bps: rqBenchmarkAtr10Bps,
            signalMinute: originatingMinute,
          },
          strongRollingV59OpportunityGatePolicy,
        )
        if (!gateDecision.admitted) {
          fullOriginatingOrders = []
        }
      }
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
      ...(originatingMinute === 1 ? executionEligibility : {}),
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
        fullOriginatingOrders = planner.onBar(29, {
          ...opening,
          ...cur29,
          positions,
          closes0to29,
          ...executionEligibility,
        })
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
            const planned = planner.onBar(29, {
              ...opening,
              ...cur29,
              positions: preWindowPositions,
              closes0to29,
              ...executionEligibility,
            })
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

  if (
    isXenonSessionReentryGateEnabled(options?.featureFlags) &&
    isXenonSessionReentryGateProtocol(protocol) &&
    orders.some((order) => order.action === 'ENTER')
  ) {
    const cutoffAt = manifest.observedAt ?? manifest.rangeEndAt
    const resolved = resolveCausalSessionClosedRoundTrips({
      sessionDate,
      cutoffAt,
      cutoffMinute: minute,
      ...(protocol?.executionModel === undefined ? {} : { feeModel: protocol.executionModel }),
      ...(options?.sessionFills === undefined ? {} : { sessionFills: options.sessionFills }),
      ...(options?.sessionClosedRoundTrips === undefined
        ? {}
        : { sessionClosedRoundTrips: options.sessionClosedRoundTrips }),
      ...(options?.sessionClosedRoundTripsError === undefined
        ? {}
        : { sessionClosedRoundTripsError: options.sessionClosedRoundTripsError }),
    })
    if (Result.isFailure(resolved)) {
      return invalid(`Session reentry round-trip resolution failed: ${resolved.failure.message}`)
    }
    const closedRoundTrips = resolved.success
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
          ...(useEvaluatedAt ? { evaluatedAt: cutoffAt } : {}),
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
  const observedNetSignals = planner.exportObservedNetSignalBps()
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
      const isObservedP2Leg = observedRankingActive && order.tag.startsWith('P2_MID')
      if (isObservedP2Leg) {
        const obsQuote = observedQuotes?.[symbolIndex]
        if (obsQuote === null || obsQuote === undefined) {
          return invalid(`Missing verified observed quote for ${order.symbol} under observed P2 ranking`)
        }
        const observedTobUsd = order.side === 'LONG' ? obsQuote.askNotionalUsd : obsQuote.bidNotionalUsd
        const observedRawSignal = observedNetSignals.get(order.symbol)
        featureContexts.push({
          observedRanking: true,
          order,
          mac,
          bar0Sc,
          mktEr,
          rqBps,
          rawSignalValue:
            observedRawSignal !== undefined && Number.isFinite(observedRawSignal) ? observedRawSignal : (rqBps ?? 0),
          atr10Bps: atr[symbolIndex] ?? 240.0,
          volScale,
          dvol10Usd: dvol[symbolIndex] ?? 0.0,
          tobUsd: observedTobUsd,
          stopBps: order.bracketMicros.stopDistanceBps,
          signalLookbackStartMinute,
          signalMinute: minute,
          originatingMinute,
          originatingBarCloseMicros: usdToMicros(originatingBar.close),
        })
        continue
      }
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
