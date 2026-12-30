import { isV60PaperXenonProtocol } from './xenon-rolling-flags'
import type { BaynFeatureFlags } from '../feature-flags/catalog'
import { Result, Schema } from 'effect'

import { BrokerEnvironment } from '../broker/identity'
import type { Fill, Order } from '../execution/contracts'
import type { IntradayBar, IntradayQuote } from '../market-data/intraday/model'
import { intradayInstantNanos, isCanonicalIntradaySecond } from '../market-data/intraday/time'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { isContinuousMarket, regularEquitySessions } from '../market-hours'
import { quantityScale } from '../quantity'
import { isUtcSourceTimestamp } from '../schemas'
import { scaledNumber } from '../strategy/execution-model/fixed-point'
import {
  OBSERVED_P2_RANKING_CONFIG,
  computeObservedAtr10Bps,
  observedP2ContinuationRejection,
  resolveObservedP2BenchmarkContext,
  resolveObservedSettlementStatus,
  type XenonObservedSessionPath,
} from '../strategy/xenon-intraday-core/observed-ranking'
import {
  defaultXenonFrozenRankingInputs,
  defaultXenonIntradayCorePolicy as policy,
  rollingXenonSchedule,
  isRollingXenonMinute,
  XENON_BASE_RISK_MULTIPLIER,
  type XenonRiskMultiplier,
} from '../strategy/xenon-intraday-core/policy'
import { usesRollingXenon } from './protocol-features'
import { resolveXenonRiskScaleSelection, usesReconciledXenonBaskets } from './protocol-schema'
import {
  XenonIntradayCorePlanner,
  type XenonObservedBarWindowStats,
  type XenonObservedQuote,
  type XenonOpenPosition,
  type XenonOrderSide,
  type XenonPlannedEnterOrder,
  type XenonPlannedOrder,
  usdToMicros,
} from '../strategy/xenon-intraday-core/signals'
import { JevContractError } from './contract'
import type { JevPortfolio } from './portfolio'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import {
  defaultSessionReentryPolicy,
  evaluateResolvedSessionReentryGate,
  isXenonSessionReentryGateProtocol,
  resolveCausalSessionClosedRoundTrips,
  type SessionClosedRoundTrip,
  type SessionReentryError,
  type SessionReentryFeeModel,
} from './session-reentry-policy'
import { v52CandidateSymbols } from './v47-equity-policy'
import { XenonHistorySchema, type XenonHistory } from './xenon-history'

const symbols = v52CandidateSymbols.map((symbol) => {
  const [baseHalfSpreadBps, tobUsd] = defaultXenonFrozenRankingInputs[symbol]
  return { symbol, baseHalfSpreadBps, tobUsd, cluster: portfolioRiskClusterForSymbol(symbol) ?? 'OTHER' } as const
})

type Bar = Pick<IntradayBar, 'symbol' | 'eventAt' | 'open' | 'close' | 'volume' | 'final'> &
  Partial<Pick<IntradayBar, 'high' | 'low' | 'vwap' | 'ingestedAt' | 'marketSession'>>
type ObservedSnapshotQuote = Pick<IntradayQuote, 'bidPrice' | 'bidSize' | 'askPrice' | 'askSize' | 'eventAt'> &
  Partial<Pick<IntradayQuote, 'symbol' | 'ingestedAt'>>

interface XenonObservation {
  readonly protocol?: Parameters<typeof usesRollingXenon>[0] &
    Parameters<typeof usesReconciledXenonBaskets>[0] & {
      readonly executionModel?: SessionReentryFeeModel
      readonly maximumQuoteAgeMs?: number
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
      readonly account: Pick<JevPortfolio['brokerState']['account'], 'equityMicros'> & {
        readonly accountId?: JevPortfolio['brokerState']['account']['accountId']
      }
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

export interface XenonSignalOptions {
  readonly graceMinutes?: XenonGraceMinutes
  readonly featureFlags?: BaynFeatureFlags
  readonly sessionClosedRoundTrips?: readonly SessionClosedRoundTrip[]
  readonly sessionClosedRoundTripsError?: SessionReentryError
  readonly sessionFills?: readonly Fill[]
  readonly eligibleF1Hedge?: (order: XenonPlannedEnterOrder) => boolean
  readonly eligibleCandidate?: (symbol: string, side?: XenonOrderSide) => boolean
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

const parseUtcNanos = (value: string): bigint | null => {
  if (!isUtcSourceTimestamp(value)) return null
  if (!isCanonicalIntradaySecond(value.slice(0, 19))) return null
  return intradayInstantNanos(value)
}

const indexXenonBarsBySymbol = (
  bars: readonly Bar[],
  open: number,
  openNanos: bigint,
  minute: number,
  cutoffNanos: bigint | null,
): Result.Result<ReadonlyMap<string, ReadonlyMap<number, Bar>>, JevContractError> => {
  const bySymbol = new Map<string, Map<number, Bar>>(symbols.map(({ symbol }) => [symbol, new Map()]))
  const eventMinuteByString = new Map<string, number | null>()

  for (const bar of bars) {
    const byMinute = bySymbol.get(bar.symbol)
    if (byMinute === undefined || !bar.final) continue
    if (cutoffNanos !== null && bar.marketSession !== undefined && bar.marketSession !== 'regular') continue
    let index = eventMinuteByString.get(bar.eventAt)
    if (index === undefined) {
      const parsedIndex = (Date.parse(bar.eventAt) - open) / 60_000
      if (
        !Number.isInteger(parsedIndex) ||
        parsedIndex < 0 ||
        parsedIndex > minute ||
        // Date.parse truncates sub-millisecond fractions. Observed ranking requires an exact minute boundary.
        (cutoffNanos !== null && parseUtcNanos(bar.eventAt) !== openNanos + BigInt(parsedIndex) * 60_000_000_000n)
      ) {
        index = null
      } else {
        index = parsedIndex
      }
      eventMinuteByString.set(bar.eventAt, index)
    }
    if (index === null) continue
    if (cutoffNanos !== null && bar.ingestedAt !== undefined) {
      const ingestedNanos = parseUtcNanos(bar.ingestedAt)
      if (ingestedNanos === null || ingestedNanos > cutoffNanos) continue
    }
    if (byMinute.has(index)) return invalid('Duplicate Xenon bar for the same symbol and minute')
    byMinute.set(index, bar)
  }

  return Result.succeed(bySymbol)
}

const extractObservedQuote = (
  symbol: string,
  quote: ObservedSnapshotQuote | undefined,
  cutoffNanos: bigint,
  sessionOpenNanos: bigint,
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
  const eventNanos = parseUtcNanos(quote.eventAt)
  if (eventNanos === null || eventNanos > cutoffNanos || eventNanos < sessionOpenNanos) return null
  if (quote.ingestedAt !== undefined) {
    const ingestedNanos = parseUtcNanos(quote.ingestedAt)
    if (ingestedNanos === null || ingestedNanos > cutoffNanos) return null
  }
  if (maximumQuoteAgeMs !== undefined) {
    if (!Number.isFinite(maximumQuoteAgeMs) || maximumQuoteAgeMs < 0) return null
    const maxAgeNanos = Number.isInteger(maximumQuoteAgeMs)
      ? BigInt(maximumQuoteAgeMs) * 1_000_000n
      : BigInt(Math.floor(maximumQuoteAgeMs * 1_000_000))
    if (cutoffNanos - eventNanos > maxAgeNanos) return null
  }
  const midPrice = 0.5 * (bidPrice + askPrice)
  if (!Number.isFinite(midPrice) || midPrice <= 0) return null
  const spreadBps = ((askPrice - bidPrice) / midPrice) * 10_000
  const bidNotionalUsd = bidPrice * bidSize
  const askNotionalUsd = askPrice * askSize
  if (
    !Number.isFinite(spreadBps) ||
    spreadBps < 0 ||
    !Number.isFinite(bidNotionalUsd) ||
    bidNotionalUsd <= 0 ||
    !Number.isFinite(askNotionalUsd) ||
    askNotionalUsd <= 0
  ) {
    return null
  }
  return {
    bidPrice,
    askPrice,
    midPrice,
    spreadBps,
    bidNotionalUsd,
    askNotionalUsd,
  }
}

const extractObservedWindowStats = (
  byMinute: ReadonlyMap<number, Bar>,
  startMinute: number,
  endMinute: number,
): XenonObservedBarWindowStats | null => {
  if (!Number.isInteger(startMinute) || !Number.isInteger(endMinute) || endMinute < startMinute) return null
  const volumeStartMinute = endMinute > startMinute ? startMinute + 1 : startMinute
  let dollarVolumeUsd = 0
  let vwapDollarVolumeUsd = 0
  let totalVolume = 0
  let vwapComplete = true
  const closesInWindow: number[] = []
  for (let t = startMinute; t <= endMinute; t++) {
    const bar = byMinute.get(t)
    if (bar === undefined) continue
    if (
      !Number.isFinite(bar.open) ||
      bar.open <= 0 ||
      !Number.isFinite(bar.close) ||
      bar.close <= 0 ||
      !Number.isFinite(bar.volume) ||
      bar.volume < 0
    ) {
      return null
    }
    if (
      bar.low !== undefined &&
      (!Number.isFinite(bar.low) || bar.low <= 0 || bar.low > Math.min(bar.open, bar.close))
    ) {
      return null
    }
    if (
      bar.high !== undefined &&
      (!Number.isFinite(bar.high) ||
        bar.high <= 0 ||
        bar.high < Math.max(bar.open, bar.close) ||
        (bar.low !== undefined && bar.high < bar.low))
    ) {
      return null
    }
    if (
      bar.vwap !== undefined &&
      bar.vwap !== null &&
      (!Number.isFinite(bar.vwap) ||
        bar.vwap <= 0 ||
        (bar.low !== undefined && bar.vwap < bar.low) ||
        (bar.high !== undefined && bar.vwap > bar.high))
    ) {
      return null
    }
    if (bar.volume === 0) {
      if (t === startMinute || t === endMinute) return null
      continue
    }
    if (t >= volumeStartMinute) {
      totalVolume += bar.volume
      if (bar.vwap !== undefined && bar.vwap !== null) {
        vwapDollarVolumeUsd += bar.vwap * bar.volume
        dollarVolumeUsd += bar.vwap * bar.volume
      } else {
        vwapComplete = false
        dollarVolumeUsd += bar.close * bar.volume
      }
      if (!Number.isFinite(dollarVolumeUsd) || !Number.isFinite(vwapDollarVolumeUsd) || !Number.isFinite(totalVolume)) {
        return null
      }
    }
    closesInWindow.push(bar.close)
  }
  let retRecentBps: number | null = null
  if (endMinute - 5 >= startMinute) {
    const endBar = byMinute.get(endMinute)
    const refBar = byMinute.get(endMinute - 5)
    if (endBar !== undefined && refBar !== undefined && refBar.volume > 0) {
      const ret = (endBar.close / refBar.close - 1) * 10_000
      if (Number.isFinite(ret)) retRecentBps = ret
    }
  }
  let pathEfficiency: number | null = null
  const minBarsForPathEfficiency = Math.max(3, Math.ceil((endMinute - startMinute + 1) / 2))
  if (
    byMinute.get(startMinute) !== undefined &&
    byMinute.get(endMinute) !== undefined &&
    closesInWindow.length >= minBarsForPathEfficiency
  ) {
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
      const rawEff = path > 0 ? Math.abs(last - first) / path : 0
      if (Number.isFinite(rawEff)) pathEfficiency = rawEff
    }
  }
  const windowVwap = totalVolume > 0 && vwapComplete ? vwapDollarVolumeUsd / totalVolume : null
  return {
    retRecentBps,
    windowVwap: windowVwap !== null && Number.isFinite(windowVwap) && windowVwap > 0 ? windowVwap : null,
    windowDollarVolumeUsd: dollarVolumeUsd,
    pathEfficiency,
  }
}

const isValidBarOhlcv = (bar: Bar): boolean => {
  if (
    !Number.isFinite(bar.open) ||
    bar.open <= 0 ||
    !Number.isFinite(bar.close) ||
    bar.close <= 0 ||
    !Number.isFinite(bar.volume) ||
    bar.volume < 0
  ) {
    return false
  }
  if (
    bar.low !== undefined &&
    (!Number.isFinite(bar.low) || bar.low <= 0 || bar.low > Math.min(bar.open, bar.close))
  ) {
    return false
  }
  if (
    bar.high !== undefined &&
    (!Number.isFinite(bar.high) ||
      bar.high <= 0 ||
      bar.high < Math.max(bar.open, bar.close) ||
      (bar.low !== undefined && bar.high < bar.low))
  ) {
    return false
  }
  if (
    bar.vwap !== undefined &&
    bar.vwap !== null &&
    (!Number.isFinite(bar.vwap) ||
      bar.vwap <= 0 ||
      (bar.low !== undefined && bar.vwap < bar.low) ||
      (bar.high !== undefined && bar.vwap > bar.high))
  ) {
    return false
  }
  return true
}

const extractObservedSessionPath = (input: {
  readonly byMinute: ReadonlyMap<number, Bar>
  readonly endMinute: number
  readonly prevSessionDate: string | null | undefined
  readonly sessionDate: string
  readonly prevClose: number | null | undefined
  readonly calendarSessionDates: readonly string[]
}): XenonObservedSessionPath | null => {
  const { byMinute, endMinute, prevSessionDate, sessionDate, prevClose, calendarSessionDates } = input
  if (!Number.isInteger(endMinute) || endMinute < OBSERVED_P2_RANKING_CONFIG.openingPhaseEndMinute) return null
  const config = OBSERVED_P2_RANKING_CONFIG
  let sessionOpen: number | null = null
  for (let t = 0; t <= config.openingBarMaxMinute; t++) {
    const bar = byMinute.get(t)
    if (bar === undefined) continue
    if (!isValidBarOhlcv(bar)) return null
    if (bar.volume > 0) {
      sessionOpen = bar.open
      break
    }
  }
  if (sessionOpen === null || !Number.isFinite(sessionOpen) || sessionOpen <= 0) return null

  let openValidCount = 0
  const minOpenBars = Math.ceil((config.openingPhaseEndMinute + 1) / 2)
  for (let t = 0; t <= config.openingPhaseEndMinute; t++) {
    const bar = byMinute.get(t)
    if (bar === undefined) continue
    if (!isValidBarOhlcv(bar)) return null
    if (bar.volume > 0) openValidCount += 1
  }
  if (openValidCount < minOpenBars) return null

  let open30Close: number | null = null
  for (let t = config.openingPhaseEndMinute; t >= config.openingPhaseMinEndMinute; t--) {
    const bar = byMinute.get(t)
    if (bar !== undefined && bar.volume > 0) {
      open30Close = bar.close
      break
    }
  }
  if (open30Close === null || !Number.isFinite(open30Close) || open30Close <= 0) return null

  let sessionDollarVolumeUsd = 0
  for (let t = 0; t <= endMinute; t++) {
    const bar = byMinute.get(t)
    if (bar === undefined) continue
    if (!isValidBarOhlcv(bar)) return null
    if (bar.volume <= 0) continue
    sessionDollarVolumeUsd +=
      bar.vwap !== undefined && bar.vwap !== null ? bar.vwap * bar.volume : bar.close * bar.volume
    if (!Number.isFinite(sessionDollarVolumeUsd)) return null
  }
  if (sessionDollarVolumeUsd <= 0) return null

  const settlementStatus = resolveObservedSettlementStatus({
    prevSessionDate,
    sessionDate,
    prevClose,
    sessionOpen,
    calendarSessionDates,
  })
  return {
    sessionOpen,
    open30Close,
    sessionDollarVolumeUsd,
    elapsedMinutes: endMinute + 1,
    prevClose: prevClose !== undefined && prevClose !== null && Number.isFinite(prevClose) && prevClose > 0 ? prevClose : null,
    settlementStatus,
  }
}

const medianFiniteValues = (values: readonly number[]): number | null => {
  const finite = values.filter((value) => Number.isFinite(value))
  if (finite.length === 0) return null
  finite.sort((a, b) => a - b)
  const mid = Math.floor(finite.length / 2)
  const hi = finite[mid]
  if (hi === undefined) return null
  if (finite.length % 2 === 1) return hi
  const lo = finite[mid - 1]
  return lo === undefined ? hi : 0.5 * (lo + hi)
}

const resolveObservedGraceBenchmarkContext = (input: {
  readonly bySymbol: ReadonlyMap<string, ReadonlyMap<number, Bar>>
  readonly lookbackStartMinute: number
  readonly endMinute: number
  readonly prevSessionDate: string | null | undefined
  readonly sessionDate: string
  readonly prevDaySymbols: Readonly<Record<string, { readonly close: number }>> | undefined
  readonly calendarSessionDates: readonly string[]
  readonly atrBySymbol: ReadonlyMap<string, number>
  readonly dvolBySymbol: ReadonlyMap<string, number>
  readonly quotesBySymbol: ReadonlyMap<string, XenonObservedQuote | null>
  readonly eligibleCandidate?: (symbol: string, side: XenonOrderSide) => boolean
  readonly pinnedSymbols?: ReadonlySet<string>
}): { readonly benchGapBps: number | null; readonly benchRthRetBps: number | null } => {
  const {
    bySymbol,
    lookbackStartMinute,
    endMinute,
    prevSessionDate,
    sessionDate,
    prevDaySymbols,
    calendarSessionDates,
    atrBySymbol,
    dvolBySymbol,
    quotesBySymbol,
    eligibleCandidate,
    pinnedSymbols,
  } = input
  const cm = symbols.map((meta) => bySymbol.get(meta.symbol)?.get(endMinute)?.close ?? 0)
  const c150 = symbols.map((meta) => bySymbol.get(meta.symbol)?.get(lookbackStartMinute)?.close ?? 0)
  const valM = symbols.map((meta) => bySymbol.get(meta.symbol)?.has(endMinute) === true)
  const val150 = symbols.map((meta) => bySymbol.get(meta.symbol)?.has(lookbackStartMinute) === true)
  const atr = symbols.map((meta) => atrBySymbol.get(meta.symbol) ?? Number.NaN)
  const dvol = symbols.map((meta) => dvolBySymbol.get(meta.symbol) ?? 0)
  const quotes = symbols.map((meta) => quotesBySymbol.get(meta.symbol) ?? null)
  const windowStats = symbols.map((meta) => {
    const symbolBars = bySymbol.get(meta.symbol)
    return symbolBars === undefined ? null : extractObservedWindowStats(symbolBars, lookbackStartMinute, endMinute)
  })
  const sessionPaths = symbols.map((meta) => {
    const symbolBars = bySymbol.get(meta.symbol)
    return symbolBars === undefined
      ? null
      : extractObservedSessionPath({
          byMinute: symbolBars,
          endMinute,
          prevSessionDate,
          sessionDate,
          prevClose: prevDaySymbols?.[meta.symbol]?.close,
          calendarSessionDates,
        })
  })
  return resolveObservedP2BenchmarkContext({
    policy,
    symbols,
    cm,
    c150,
    valM,
    val150,
    atr,
    dvol,
    observed: { quotes, windowStats, sessionPaths },
    ...(eligibleCandidate === undefined ? {} : { eligibleCandidate }),
    ...(pinnedSymbols === undefined ? {} : { pinnedSymbols }),
  })
}

export const xenonDecisionWindow = (
  manifest: XenonObservation['snapshot']['manifest'],
  protocol: XenonObservation['protocol'],
  graceMinutes: XenonGraceMinutes,
) => {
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
  return Result.succeed({ session, open, totalMinutes, minute, originatingMinute })
}

export const rollingCloseRejection = (
  symbol: string,
  side: XenonOrderSide,
  startClose: number | undefined,
  endClose: number | undefined,
): string | undefined => {
  if (startClose === undefined || endClose === undefined)
    return `Xenon target ${symbol} lacks completed rolling evidence`
  const start = scaledNumber(startClose, 'rolling close', 1_000_000_000)
  const end = scaledNumber(endClose, 'rolling close', 1_000_000_000)
  if (Result.isFailure(start) || Result.isFailure(end) || start.success <= 0n || end.success <= 0n)
    return `Xenon target ${symbol} has invalid or duplicate rolling evidence`
  const move = side === 'SHORT' ? start.success - end.success : end.success - start.success
  if (move * 10_000n < start.success * BigInt(policy.p2MidMinReturnBps))
    return `Xenon target ${symbol} no longer confirms the ${policy.p2MidMinReturnBps}bp rolling signal during grace`
  return undefined
}

export const observedRollingContinuationRejection = (input: {
  readonly symbol: string
  readonly side: XenonOrderSide
  readonly protocol: XenonObservation['protocol']
  readonly manifest: XenonObservation['snapshot']['manifest']
  readonly bars: readonly Bar[]
  readonly latestQuotes?: Readonly<Record<string, ObservedSnapshotQuote>>
  readonly xenonHistory?: XenonHistory
  readonly open: number
  readonly minute: number
  readonly originatingMinute: number
  readonly eligibleCandidate?: (symbol: string, side: XenonOrderSide) => boolean
  readonly pinnedSymbols?: ReadonlySet<string>
}): string | undefined => {
  const {
    symbol,
    side,
    protocol,
    manifest,
    bars,
    latestQuotes,
    xenonHistory,
    open,
    minute,
    originatingMinute,
    eligibleCandidate,
    pinnedSymbols,
  } = input
  const cutoffAt = manifest.observedAt ?? manifest.rangeEndAt
  const cutoffNanos = parseUtcNanos(cutoffAt)
  const rangeEndNanos = parseUtcNanos(manifest.rangeEndAt)
  if (cutoffNanos === null || rangeEndNanos === null || cutoffNanos < rangeEndNanos) {
    return `Xenon target ${symbol} lacks a valid observed cutoff timestamp during grace`
  }
  const openNanos = BigInt(open) * 1_000_000n
  const indexedBars = indexXenonBarsBySymbol(bars, open, openNanos, minute, cutoffNanos)
  if (Result.isFailure(indexedBars)) {
    return `Xenon target ${symbol} has invalid or duplicate rolling evidence`
  }
  const bySymbol = indexedBars.success
  const byMinute = bySymbol.get(symbol)
  if (byMinute === undefined) {
    return `Xenon target ${symbol} lacks completed rolling evidence`
  }
  const lookbackStartMinute = originatingMinute - rollingXenonSchedule.lookbackMinutes
  const excludedSymbols = new Set((manifest.candidateExclusions ?? []).map((entry) => entry.symbol))
  const effectiveMaxQuoteAgeMs = manifest.maximumQuoteAgeMs ?? protocol?.maximumQuoteAgeMs
  const quotesBySymbol = new Map<string, XenonObservedQuote | null>()
  for (const meta of symbols) {
    quotesBySymbol.set(
      meta.symbol,
      extractObservedQuote(
        meta.symbol,
        latestQuotes?.[meta.symbol],
        cutoffNanos,
        openNanos,
        effectiveMaxQuoteAgeMs,
        excludedSymbols.has(meta.symbol),
      ),
    )
  }
  const quote = quotesBySymbol.get(symbol) ?? null
  const windowStats = extractObservedWindowStats(byMinute, lookbackStartMinute, minute)
  const atrBySymbol = new Map<string, number>()
  const dvolBySymbol = new Map<string, number>()
  let prevSessionDate: string | null = null
  let prevDaySymbols: Readonly<Record<string, { readonly close: number }>> | undefined
  if (validHistory(xenonHistory) && xenonHistory.every((day) => day.sessionDate < manifest.sessionDate && day.symbols[symbol] !== undefined)) {
    const prevDay = xenonHistory.at(-1)
    prevSessionDate = prevDay?.sessionDate ?? null
    prevDaySymbols = prevDay?.symbols
    const dvolTail = xenonHistory.slice(-policy.dvolLookbackSessions)
    for (const meta of symbols) {
      const ranges: number[] = []
      let hasAllDays = true
      for (const day of xenonHistory) {
        const stats = day.symbols[meta.symbol]
        if (stats === undefined) {
          hasAllDays = false
          break
        }
        ranges.push(stats.rangeBps)
      }
      if (hasAllDays) {
        const computed = computeObservedAtr10Bps(ranges, policy.atrLookbackSessions)
        if (computed !== undefined) atrBySymbol.set(meta.symbol, computed)
      }
      const dvols: number[] = []
      for (const day of dvolTail) {
        const st = day.symbols[meta.symbol]
        if (st !== undefined && Number.isFinite(st.volume) && Number.isFinite(st.close) && st.volume >= 0 && st.close > 0) {
          dvols.push(st.volume * st.close)
        }
      }
      const med = medianFiniteValues(dvols)
      if (med !== null && med > 0) dvolBySymbol.set(meta.symbol, med)
    }
  }
  const calendarSessionDates = isContinuousMarket(manifest.calendar)
    ? []
    : regularEquitySessions(manifest.calendar).map((day) => day.date)
  const sessionPath = extractObservedSessionPath({
    byMinute,
    endMinute: minute,
    prevSessionDate,
    sessionDate: manifest.sessionDate,
    prevClose: prevDaySymbols?.[symbol]?.close,
    calendarSessionDates,
  })
  const benchmarkContext = resolveObservedGraceBenchmarkContext({
    bySymbol,
    lookbackStartMinute,
    endMinute: minute,
    prevSessionDate,
    sessionDate: manifest.sessionDate,
    prevDaySymbols,
    calendarSessionDates,
    atrBySymbol,
    dvolBySymbol,
    quotesBySymbol,
    ...(eligibleCandidate === undefined ? {} : { eligibleCandidate }),
    ...(pinnedSymbols === undefined ? {} : { pinnedSymbols }),
  })
  return observedP2ContinuationRejection({
    symbol,
    side,
    startClose: byMinute.get(lookbackStartMinute)?.close,
    endClose: byMinute.get(minute)?.close,
    quote,
    windowStats,
    atrBps: atrBySymbol.get(symbol),
    sessionPath,
    dvolUsd: dvolBySymbol.get(symbol),
    isEtf: portfolioRiskClusterForSymbol(symbol) === 'BROAD_INDEX',
    benchGapBps: benchmarkContext.benchGapBps,
    benchRthRetBps: benchmarkContext.benchRthRetBps,
  })
}

export const evaluateXenonPlanWithFullBasket = (
  observation: XenonObservation,
  options?: XenonSignalOptions,
): Result.Result<
  {
    readonly orders: readonly XenonPlannedOrder[]
    readonly observedP2ShortPeers?: readonly string[]
    readonly fullOriginatingOrders: readonly XenonPlannedOrder[]
    readonly featureContexts: readonly XenonCandidateFeatureContext[]
    readonly rqBps: number | null
    readonly rqBenchmarkAtr10Bps: number | null
  },
  JevContractError
> => {
  const {
    snapshot,
    snapshot: { manifest, latestQuotes },
    portfolio,
    xenonHistory,
    xenonFilledSymbols = [],
    protocol,
  } = observation
  const graceMinutes: XenonGraceMinutes = options?.graceMinutes ?? 0
  const { sessionDate } = manifest
  const window = xenonDecisionWindow(manifest, protocol, graceMinutes)
  if (Result.isFailure(window)) return Result.fail(window.failure)
  const { open, totalMinutes, minute, originatingMinute } = window.success
  const reentryCutoffAt = manifest.observedAt ?? manifest.rangeEndAt
  let resolvedClosedRoundTrips: readonly SessionClosedRoundTrip[] = []
  if (isXenonSessionReentryGateProtocol(protocol)) {
    const accountId = portfolio?.brokerState.account.accountId
    const resolved = resolveCausalSessionClosedRoundTrips({
      sessionDate,
      ...(accountId === undefined ? {} : { accountId }),
      cutoffAt: reentryCutoffAt,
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
    resolvedClosedRoundTrips = resolved.success
  }
  const admitsReentry = (symbol: string, side: XenonOrderSide): boolean =>
    evaluateResolvedSessionReentryGate({
      closedRoundTrips: resolvedClosedRoundTrips,
      symbol,
      side,
      evaluatedAt: reentryCutoffAt,
      evaluatedMinute: minute,
      policy: defaultSessionReentryPolicy,
    }).admitted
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

  const rollingEntry =
    protocol !== undefined && usesRollingXenon(protocol) && isRollingXenonMinute(originatingMinute, totalMinutes)
  const phaseTwo = rollingEntry || originatingMinute === policy.p2MidEntryMinute
  const observedRankingEnabled =
    isV60PaperXenonProtocol(protocol) && options?.featureFlags?.xenonObservedRanking === true
  const observedP2Active = phaseTwo && observedRankingEnabled
  const observedOpeningActive = !phaseTwo && observedRankingEnabled
  const cutoffNanos = observedRankingEnabled ? parseUtcNanos(reentryCutoffAt) : null
  const rangeEndNanos = observedRankingEnabled ? parseUtcNanos(manifest.rangeEndAt) : null
  if (observedRankingEnabled && (cutoffNanos === null || rangeEndNanos === null || cutoffNanos < rangeEndNanos)) {
    return invalid('Invalid cutoff timestamp for Xenon observed ranking')
  }
  const openNanos = BigInt(open) * 1_000_000n
  const indexedBars = indexXenonBarsBySymbol(snapshot.bars, open, openNanos, minute, cutoffNanos)
  if (Result.isFailure(indexedBars)) return Result.fail(indexedBars.failure)
  const bySymbol = indexedBars.success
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

  const signalLookbackStartMinute = phaseTwo ? originatingMinute - rollingXenonSchedule.lookbackMinutes : 0
  const hasEligibilityFilter = options?.eligibleCandidate !== undefined || options?.eligibleF1Hedge !== undefined
  const pinnedSymbols =
    (hasEligibilityFilter || observedRankingEnabled) && xenonFilledSymbols.length > 0
      ? new Set(xenonFilledSymbols)
      : undefined
  const baseEligibleCandidate = options?.eligibleCandidate
  let eligibleCandidate = baseEligibleCandidate
  let observedQuotes: readonly (XenonObservedQuote | null)[] | undefined
  if (observedRankingEnabled && cutoffNanos !== null) {
    const effectiveMaxQuoteAgeMs = manifest.maximumQuoteAgeMs ?? protocol?.maximumQuoteAgeMs
    if (resolvedClosedRoundTrips.length > 0) {
      eligibleCandidate = (symbol, side) => {
        if (baseEligibleCandidate !== undefined && !baseEligibleCandidate(symbol, side)) return false
        return side === undefined || xenonFilledSymbols.includes(symbol) || admitsReentry(symbol, side)
      }
    }
    const excludedSymbols = new Set((manifest.candidateExclusions ?? []).map((entry) => entry.symbol))
    observedQuotes = symbols.map(({ symbol }) =>
      extractObservedQuote(
        symbol,
        latestQuotes?.[symbol],
        cutoffNanos,
        openNanos,
        effectiveMaxQuoteAgeMs,
        excludedSymbols.has(symbol),
      ),
    )
  }
  const executionEligibility = {
    ...(eligibleCandidate === undefined ? {} : { eligibleCandidate }),
    ...(pinnedSymbols === undefined ? {} : { pinnedSymbols }),
  }
  const pinnedSides =
    observedOpeningActive && pinnedSymbols !== undefined
      ? new Map(
          positions.filter((position) => pinnedSymbols.has(position.symbol)).map(({ symbol, side }) => [symbol, side]),
        )
      : undefined
  const observedOpeningInput =
    observedOpeningActive && observedQuotes !== undefined
      ? {
          observedOpeningQuotes: observedQuotes,
          ...(pinnedSides === undefined ? {} : { pinnedSides }),
        }
      : {}
  if (phaseTwo) {
    const prevDay = xenonHistory.at(-1)
    const calendarSessionDates = isContinuousMarket(manifest.calendar)
      ? []
      : regularEquitySessions(manifest.calendar).map((day) => day.date)
    let observedRankingInput:
      | {
          readonly quotes: readonly (XenonObservedQuote | null)[]
          readonly windowStats: readonly (XenonObservedBarWindowStats | null)[]
          readonly sessionPaths: readonly (XenonObservedSessionPath | null)[]
        }
      | undefined
    if (observedP2Active && observedQuotes !== undefined) {
      const windowStats = symbols.map(({ symbol }) => {
        const symbolBars = bySymbol.get(symbol)
        return symbolBars === undefined
          ? null
          : extractObservedWindowStats(symbolBars, signalLookbackStartMinute, originatingMinute)
      })
      const sessionPaths = symbols.map(({ symbol }) => {
        const symbolBars = bySymbol.get(symbol)
        return symbolBars === undefined
          ? null
          : extractObservedSessionPath({
              byMinute: symbolBars,
              endMinute: originatingMinute,
              prevSessionDate: prevDay?.sessionDate,
              sessionDate,
              prevClose: prevDay?.symbols[symbol]?.close,
              calendarSessionDates,
            })
      })
      observedRankingInput = { quotes: observedQuotes, windowStats, sessionPaths }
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
    orders = remainingReconciledBasketOrders(fullOriginatingOrders)
    if (rollingEntry && isV60PaperXenonProtocol(protocol) && minute > originatingMinute) {
      // Keep the checkpoint and any fills pinned. Only a pending leg needs
      // to confirm again on this completed bar before requesting an answer.
      if (observedP2Active) {
        const graceMetrics = planner.exportSignalMetrics()
        const observedAtr10Bps = graceMetrics.atr10Bps
        const atrBySymbol = new Map<string, number>()
        const dvolBySymbol = new Map<string, number>()
        const quotesBySymbol = new Map<string, XenonObservedQuote | null>()
        for (const [idx, meta] of symbols.entries()) {
          const atrValue = observedAtr10Bps[idx]
          if (atrValue !== undefined && Number.isFinite(atrValue) && atrValue > 0) {
            atrBySymbol.set(meta.symbol, atrValue)
          }
          dvolBySymbol.set(meta.symbol, graceMetrics.dvol10Usd[idx] ?? 0)
          quotesBySymbol.set(meta.symbol, observedQuotes?.[idx] ?? null)
        }
        const benchmarkContext = resolveObservedGraceBenchmarkContext({
          bySymbol,
          lookbackStartMinute: signalLookbackStartMinute,
          endMinute: minute,
          prevSessionDate: prevDay?.sessionDate,
          sessionDate,
          prevDaySymbols: prevDay?.symbols,
          calendarSessionDates,
          atrBySymbol,
          dvolBySymbol,
          quotesBySymbol,
          ...(eligibleCandidate === undefined
            ? {}
            : { eligibleCandidate: (candidateSymbol, candidateSide) => eligibleCandidate(candidateSymbol, candidateSide) }),
          ...(pinnedSymbols === undefined ? {} : { pinnedSymbols }),
        })
        orders = orders.filter((order) => {
          if (order.action !== 'ENTER') return true
          const bars = bySymbol.get(order.symbol)
          const symbolIndex = symbolIndexByName.get(order.symbol)
          const sessionPath =
            bars === undefined
              ? null
              : extractObservedSessionPath({
                  byMinute: bars,
                  endMinute: minute,
                  prevSessionDate: prevDay?.sessionDate,
                  sessionDate,
                  prevClose: prevDay?.symbols[order.symbol]?.close,
                  calendarSessionDates,
                })
          return (
            observedP2ContinuationRejection({
              symbol: order.symbol,
              side: order.side,
              startClose: bars?.get(signalLookbackStartMinute)?.close,
              endClose: bars?.get(minute)?.close,
              quote: symbolIndex === undefined ? null : observedQuotes?.[symbolIndex],
              windowStats:
                bars === undefined ? null : extractObservedWindowStats(bars, signalLookbackStartMinute, minute),
              atrBps: symbolIndex === undefined ? undefined : observedAtr10Bps[symbolIndex],
              sessionPath,
              dvolUsd: dvolBySymbol.get(order.symbol),
              isEtf: portfolioRiskClusterForSymbol(order.symbol) === 'BROAD_INDEX',
              benchGapBps: benchmarkContext.benchGapBps,
              benchRthRetBps: benchmarkContext.benchRthRetBps,
            }) === undefined
          )
        })
      } else {
        orders = orders.filter((order) => {
          if (order.action !== 'ENTER') return true
          const bars = bySymbol.get(order.symbol)
          return (
            rollingCloseRejection(
              order.symbol,
              order.side,
              bars?.get(signalLookbackStartMinute)?.close,
              bars?.get(minute)?.close,
            ) === undefined
          )
        })
      }
    }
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
      ...(originatingMinute === 1 ? observedOpeningInput : {}),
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
          ...observedOpeningInput,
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
              ...observedOpeningInput,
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

  if (!observedP2Active && resolvedClosedRoundTrips.length > 0 && orders.some((order) => order.action === 'ENTER')) {
    const admitsOrder = (order: XenonPlannedOrder): boolean =>
      order.action !== 'ENTER' || xenonFilledSymbols.includes(order.symbol) || admitsReentry(order.symbol, order.side)
    fullOriginatingOrders = fullOriginatingOrders.filter(admitsOrder)
    orders = orders.filter(admitsOrder)
  }

  const signalMetrics = planner.exportSignalMetrics()
  const observedP2 = planner.exportObservedP2()
  const featureContexts: XenonCandidateFeatureContext[] = []
  if (orders.some((order) => order.action === 'ENTER')) {
    const { mac, atr10Bps: atr, dvol10Usd: dvol, volScale, mktEr, rqBps } = signalMetrics
    for (const order of orders) {
      if (order.action !== 'ENTER') continue
      const symbolIndex = symbolIndexByName.get(order.symbol)
      const meta = symbolIndex === undefined ? undefined : symbols[symbolIndex]
      const atr10Bps = symbolIndex === undefined ? undefined : atr[symbolIndex]
      const originatingBar = bySymbol.get(order.symbol)?.get(originatingMinute)
      if (symbolIndex === undefined || meta === undefined || atr10Bps === undefined || originatingBar === undefined) {
        return invalid(`Missing Xenon originating bar context for ${order.symbol}`)
      }
      const bar0ScRaw = bar0ScArray?.[symbolIndex]
      const bar0Sc = bar0ScRaw !== undefined && Number.isFinite(bar0ScRaw) ? bar0ScRaw : null
      const isObservedP2Leg = observedP2Active && order.tag.startsWith('P2_MID')
      let tobUsd = meta.tobUsd
      let rawSignalValue = rawSignalValueForOrder(order.tag, { mac, bar0Sc, mktEr, rqBps })
      if (observedRankingEnabled) {
        const quote = observedQuotes?.[symbolIndex]
        if (quote === null || quote === undefined) {
          return invalid(`Missing verified observed quote for ${order.symbol} under observed ranking`)
        }
        tobUsd = order.side === 'LONG' ? quote.askNotionalUsd : quote.bidNotionalUsd
        if (isObservedP2Leg) {
          const netSignal = observedP2?.netSignalBpsBySymbol.get(order.symbol)
          if (netSignal === undefined || !Number.isFinite(netSignal)) {
            return invalid(`Missing observed signal for ${order.symbol} under observed ranking`)
          }
          rawSignalValue = netSignal
        }
      }
      featureContexts.push({
        ...(observedRankingEnabled ? { observedRanking: true as const } : {}),
        order,
        mac,
        bar0Sc,
        mktEr,
        rqBps,
        rawSignalValue,
        atr10Bps,
        volScale,
        dvol10Usd: dvol[symbolIndex] ?? 0.0,
        tobUsd,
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
    ...(observedP2Active ? { observedP2ShortPeers: observedP2?.shortEligibilitySymbols ?? [] } : {}),
    rqBps: signalMetrics.rqBps,
    rqBenchmarkAtr10Bps: signalMetrics.rqBenchmarkAtr10Bps,
  })
}

export const xenonOrders = (
  observation: XenonObservation,
  options?: XenonSignalOptions,
): Result.Result<readonly XenonPlannedOrder[], JevContractError> =>
  evaluateXenonPlanWithFullBasket(observation, options).pipe(Result.map(({ orders }) => orders))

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
  evaluateXenonPlanWithFullBasket(observation, options).pipe(Result.map(({ featureContexts }) => featureContexts))
