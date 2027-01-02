import { isPaperXenonV60OrNewerProtocol } from './xenon-rolling-flags'
import type { BaynFeatureFlags } from '../feature-flags/catalog'
import { Result, Schema } from 'effect'

import { BrokerEnvironment } from '../broker/identity'
import type { Order } from '../execution/contracts'
import { normalizedProtectionActivity } from '../execution/reconciled-protection-orders'
import type { IntradayBar, IntradayQuote, IntradayTrade } from '../market-data/intraday/model'
import { compareIntradayInstants, intradayInstantNanos, isCanonicalIntradaySecond } from '../market-data/intraday/time'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { isContinuousMarket, regularEquitySessions } from '../market-hours'
import { quantityScale } from '../quantity'
import { isUtcSourceTimestamp } from '../schemas'
import { equityFeeScheduleAt } from '../strategy/execution-model/fees'
import { priceNumberToMicros, scaledNumber } from '../strategy/execution-model/fixed-point'
import {
  computeObservedAtr10Bps,
  evaluateObservedP2LegEconomics,
  observedP2ContinuationRejection,
  type ObservedP2ExclusionCategory,
  type ObservedP2FeeContext,
  type ObservedP2LegEconomicsRejectionKind,
  type ObservedP2SelectionExclusion,
} from '../strategy/xenon-intraday-core/observed-ranking'
import { incumbentXenonServingPolicy } from './setups/incumbent'
import { requireIncumbentLeg } from './setups/incumbent-metadata'
import { compileSetupSchedule } from './setups/schedule'
import type { CompiledSessionSchedule } from './setups/types'
import {
  defaultXenonFrozenRankingInputs,
  defaultXenonIntradayCorePolicy as policy,
  effectiveXenonHoldMinutes,
  isRollingXenonMinute,
  rollingXenonSchedule,
  XENON_BASE_RISK_MULTIPLIER,
  XENON_TRIPLE_RISK_MULTIPLIER,
  type XenonRiskMultiplier,
} from '../strategy/xenon-intraday-core/policy'
import { isJevProtocolV62OrNewer, usesRollingXenon } from './protocol-features'
import { resolveXenonRiskScaleSelection, usesReconciledXenonBaskets } from './protocol-schema'
import {
  XenonIntradayCorePlanner,
  type XenonBarInput,
  type XenonObservedBarWindowStats,
  type XenonObservedQuote,
  type XenonObservedTechnicalCompleteness,
  type XenonOpeningCorroboration,
  type XenonOpenPosition,
  type XenonOrderSide,
  type XenonPlannedEnterOrder,
  type XenonPlannedOrder,
  usdToMicros,
} from '../strategy/xenon-intraday-core/signals'
import { JevContractError } from './contract'
import { heldStopRisk } from './held-stop-risk'
import { isTerminalJevOrder, JevPurpose, type JevPortfolio } from './portfolio'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import { matchesObservedIexSource, signalPriceMicros, type IexSource } from './signal-window'
import { evaluateTradeAnchoredQuoteAnchor } from './trade-anchored-entry'
import { trailing5sTradeBucketForSymbol } from './trade-anchored-snapshot'
import { computeObservedTechnicalCompleteness } from './xenon-observed-market'
import {
  defaultSessionReentryPolicy,
  evaluateResolvedSessionReentryGate,
  isXenonSessionReentryGateProtocol,
  pickSessionReentrySourceOptions,
  resolveCausalSessionReentry,
  type SessionReentryHistory,
  type SessionReentryFeeModel,
  type SessionReentrySourceOptions,
} from './session-reentry-policy'
import {
  portfolioRiskPolicyForProtocol,
  v52CandidateSymbols,
  v59XenonTradeAnchoredEntryPolicy,
} from './v47-equity-policy'
import { v62PortfolioRiskPolicyForRiskScale } from './v62-risk-policy'
import { preferIndependentXenonLegs } from './xenon-concentration'
import type { XenonExposurePreference } from '../strategy/xenon-intraday-core/observed-ranking'
import { XenonHistorySchema, type XenonHistory } from './xenon-history'
import type { PeerContextIndex } from './xenon-peer-context'
import { buildObservedWebullTapeEvidenceFromManifest } from './xenon-webull-tape'
import {
  selectRollingSlotAlternative,
  type RollingSlotAlternativeResult,
} from '../system-assessment/policy-comparison-experiments'

const symbols = v52CandidateSymbols.map((symbol) => {
  const [baseHalfSpreadBps, tobUsd] = defaultXenonFrozenRankingInputs[symbol]
  return { symbol, baseHalfSpreadBps, tobUsd, cluster: portfolioRiskClusterForSymbol(symbol) ?? 'OTHER' } as const
})

type Bar = Pick<IntradayBar, 'symbol' | 'eventAt' | 'open' | 'close' | 'volume' | 'final'> &
  Partial<
    Pick<
      IntradayBar,
      | 'high'
      | 'low'
      | 'vwap'
      | 'ingestedAt'
      | 'marketSession'
      | 'provider'
      | 'feed'
      | 'delayClass'
      | 'universeId'
      | 'universeSymbolHash'
      | 'channel'
      | 'schemaVersion'
      | 'tradeCount'
      | 'sourceTopic'
      | 'sourcePartition'
      | 'sourceOffset'
    >
  >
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
      readonly feed?: StrategyMarketSnapshot['manifest']['feed']
      readonly delayClass?: StrategyMarketSnapshot['manifest']['delayClass']
      readonly universeId?: StrategyMarketSnapshot['manifest']['universeId']
      readonly universeSymbolHash?: StrategyMarketSnapshot['manifest']['universeSymbolHash']
      readonly streaming?: Pick<StrategyMarketSnapshot['manifest']['streaming'], 'technical'> & {
        readonly webull?: StrategyMarketSnapshot['manifest']['streaming']['webull']
      }
    }
    readonly bars: readonly Bar[]
    readonly latestQuotes?: Readonly<Record<string, ObservedSnapshotQuote>>
    readonly trades?: readonly (Pick<IntradayTrade, 'symbol' | 'price' | 'size' | 'eventAt'> &
      Partial<Pick<IntradayTrade, 'ingestedAt'>>)[]
  }
  readonly portfolio?: {
    readonly purpose?: JevPortfolio['purpose']
    readonly concurrentDisjointPositions?: boolean
    readonly protectionActivity?: Extract<JevPortfolio, { readonly purpose: JevPurpose.Entry }>['protectionActivity']
    readonly brokerState: {
      readonly account: Pick<JevPortfolio['brokerState']['account'], 'equityMicros'> & {
        readonly accountId?: JevPortfolio['brokerState']['account']['accountId']
      }
      readonly positions: readonly Pick<
        JevPortfolio['brokerState']['positions'][number],
        'symbol' | 'quantityAtoms' | 'marketPriceMicros'
      >[]
      readonly orders?: readonly (Pick<
        Order,
        | 'brokerOrderId'
        | 'clientOrderId'
        | 'intentId'
        | 'accountId'
        | 'symbol'
        | 'side'
        | 'parentBrokerOrderId'
        | 'filledQuantityAtoms'
      > &
        Partial<Pick<Order, 'status' | 'orderType' | 'quantityAtoms' | 'stopPriceMicros' | 'limitPriceMicros'>>)[]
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
): XenonRiskMultiplier => {
  if (protocol === undefined || (environment !== undefined && environment !== BrokerEnvironment.Sandbox)) {
    return XENON_BASE_RISK_MULTIPLIER
  }
  if (isJevProtocolV62OrNewer(protocol)) {
    return featureFlags?.xenonTripleRisk === true ? XENON_TRIPLE_RISK_MULTIPLIER : XENON_BASE_RISK_MULTIPLIER
  }
  return resolveXenonRiskScaleSelection(protocol, featureFlags?.xenonTripleRisk).targetScaleFactor
}

export interface XenonSignalOptions extends SessionReentrySourceOptions {
  readonly graceMinutes?: XenonGraceMinutes
  readonly setupSchedule?: CompiledSessionSchedule
  readonly featureFlags?: BaynFeatureFlags
  readonly eligibleF1Hedge?: (order: XenonPlannedEnterOrder) => boolean
  readonly eligibleCandidate?: (symbol: string, side?: XenonOrderSide) => boolean
  readonly classifyIneligible?: (
    symbol: string,
    side: XenonOrderSide,
  ) => { readonly category: ObservedP2ExclusionCategory; readonly detail: string } | undefined
  readonly eligibleObservedP2Order?: (
    order: XenonPlannedEnterOrder,
    pinnedOrders?: readonly XenonPlannedEnterOrder[],
  ) => Result.Result<boolean, JevContractError>
  readonly peerIndexFor?: (signalLookbackStartMinute: number) => PeerContextIndex | null
  readonly structuralEligibleCandidate?: (symbol: string, side?: XenonOrderSide) => boolean
  readonly assumeOpeningQuotesLiquid?: boolean
  readonly rollingSlotAlternative?: {
    readonly servingAccountId: string
    readonly researchAccountId: string
    readonly questionPolicyHash: string
    readonly maxPaidRequestsPerOpportunity: number
  }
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

export const originatingXenonDecisionMinute = (
  minute: number,
  graceMinutes: XenonGraceMinutes = 0,
  protocol?: XenonObservation['protocol'],
  totalMinutes?: number,
  schedule?: CompiledSessionSchedule,
): number | null => {
  const scheduleProtocol =
    protocol !== undefined && isJevProtocolV62OrNewer(protocol)
      ? { ...protocol, schemaVersion: 'bayn.jev.protocol.v61' }
      : protocol
  const compiled = schedule ?? compileSetupSchedule(incumbentXenonServingPolicy, scheduleProtocol)
  return compiled.originatingMinuteFor(minute, totalMinutes, graceMinutes)?.originatingMinute ?? null
}

export const isXenonDecisionOrGraceMinute = (
  minute: number,
  graceMinutes: XenonGraceMinutes = 0,
  protocol?: XenonObservation['protocol'],
  totalMinutes?: number,
  schedule?: CompiledSessionSchedule,
): boolean => originatingXenonDecisionMinute(minute, graceMinutes, protocol, totalMinutes, schedule) !== null

const rawSignalValueForOrder = (
  tag: string,
  features: {
    readonly mac: number | null
    readonly bar0Sc: number | null
    readonly mktEr: number | null
    readonly rqBps: number | null
  },
): number => {
  return features[requireIncumbentLeg(tag).rawSignalKey] ?? 0
}

const symbolIndexByName = new Map<string, number>(symbols.map(({ symbol }, index) => [symbol, index]))

const verifiedPriorWindowProtectedSymbols = (input: {
  readonly protocol: XenonObservation['protocol']
  readonly portfolio: NonNullable<XenonObservation['portfolio']>
  readonly openBrokerPositions: readonly Pick<
    JevPortfolio['brokerState']['positions'][number],
    'symbol' | 'quantityAtoms' | 'marketPriceMicros'
  >[]
  readonly xenonFilledSymbols: readonly string[]
  readonly rollingEntry: boolean
  readonly tripleRisk: boolean
}): ReadonlySet<string> | null => {
  const { protocol, portfolio, openBrokerPositions, xenonFilledSymbols, rollingEntry, tripleRisk } = input
  const filledSet = new Set(xenonFilledSymbols)
  if (filledSet.size !== xenonFilledSymbols.length) return null
  const openSymbols = new Set(openBrokerPositions.map((position) => position.symbol))
  if (openSymbols.size !== openBrokerPositions.length) return null
  const priorPositions = openBrokerPositions.filter((position) => !filledSet.has(position.symbol))
  if (priorPositions.length === 0) return new Set<string>()
  if (
    !rollingEntry ||
    protocol === undefined ||
    (!isPaperXenonV60OrNewerProtocol(protocol) && !isJevProtocolV62OrNewer(protocol)) ||
    portfolio.purpose !== JevPurpose.Entry ||
    portfolio.concurrentDisjointPositions !== true ||
    portfolio.brokerState.orders === undefined
  ) {
    return null
  }
  const riskPolicy = isJevProtocolV62OrNewer(protocol)
    ? v62PortfolioRiskPolicyForRiskScale(tripleRisk)
    : portfolioRiskPolicyForProtocol(protocol, tripleRisk)
  if (openBrokerPositions.length >= riskPolicy.maxConcurrentPositions) return null
  if (openBrokerPositions.some((position) => !symbolIndexByName.has(position.symbol))) return null
  const activeOrders = portfolio.brokerState.orders.filter(
    (order) => order.status === undefined || !isTerminalJevOrder(order.status),
  )
  // Every non-terminal broker order must be Bayn-attributed and carry reconciled status metadata.
  if (activeOrders.some((order) => order.intentId === undefined || order.status === undefined)) return null
  const activity = portfolio.protectionActivity
  const risk = heldStopRisk(
    openBrokerPositions,
    activeOrders.map((order) => ({
      ...order,
      orderType: order.orderType,
      group: order.parentBrokerOrderId ?? order.brokerOrderId,
      activity: activity?.[order.brokerOrderId] ?? normalizedProtectionActivity(order.status!),
    })),
    undefined,
  )
  if (Result.isFailure(risk)) return null
  return new Set(priorPositions.map((position) => position.symbol))
}

const parseUtcNanos = (value: string): bigint | null => {
  if (!isUtcSourceTimestamp(value)) return null
  if (!isCanonicalIntradaySecond(value.slice(0, 19))) return null
  return intradayInstantNanos(value)
}

const manifestIexSource = (manifest: XenonObservation['snapshot']['manifest']): IexSource | null =>
  manifest.feed !== undefined &&
  manifest.delayClass !== undefined &&
  manifest.universeId !== undefined &&
  manifest.universeSymbolHash !== undefined
    ? {
        feed: manifest.feed,
        delayClass: manifest.delayClass,
        universeId: manifest.universeId,
        universeSymbolHash: manifest.universeSymbolHash,
      }
    : null

const isValidObservedBar = (bar: Bar): boolean => {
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
  if (bar.low !== undefined && (!Number.isFinite(bar.low) || bar.low <= 0 || bar.low > Math.min(bar.open, bar.close))) {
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

const isValidObservedTradedBar = (bar: Bar | undefined): bar is Bar =>
  bar !== undefined && isValidObservedBar(bar) && bar.volume > 0

const indexXenonBarsBySymbol = (
  bars: readonly Bar[],
  open: number,
  openNanos: bigint,
  minute: number,
  cutoffNanos: bigint | null,
  iexSource: IexSource | null = null,
): Result.Result<ReadonlyMap<string, ReadonlyMap<number, Bar>>, JevContractError> => {
  const bySymbol = new Map<string, Map<number, Bar>>(symbols.map(({ symbol }) => [symbol, new Map()]))
  const eventMinuteByString = new Map<string, number | null>()

  for (const bar of bars) {
    const byMinute = bySymbol.get(bar.symbol)
    if (byMinute === undefined || !bar.final) continue
    if (cutoffNanos !== null) {
      if (iexSource !== null) {
        if (
          bar.marketSession !== 'regular' ||
          bar.ingestedAt === undefined ||
          bar.provider === undefined ||
          bar.feed === undefined ||
          bar.delayClass === undefined ||
          bar.universeId === undefined ||
          bar.universeSymbolHash === undefined ||
          !matchesObservedIexSource(
            {
              provider: bar.provider,
              feed: bar.feed,
              delayClass: bar.delayClass,
              universeId: bar.universeId,
              universeSymbolHash: bar.universeSymbolHash,
            },
            iexSource,
          )
        ) {
          continue
        }
      } else if (bar.marketSession !== undefined && bar.marketSession !== 'regular') {
        continue
      }
    }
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

const V62_OPENING_WEBULL_MAX_SPREAD_BPS = 25

/**
 * Pure, strictly causal `09:31 ET` opening liquidity corroboration for dormant `bayn.jev.protocol.v62`.
 * Replaces single-venue IEX `2.5-4.1 bp` / `$10k` TOB hard rejection with trade-tape corroboration
 * aligned with `v59XenonTradeAnchoredEntryPolicy` and/or verified Webull Nasdaq Basic MQTT evidence.
 * Enforces zero lookahead, freshness ceilings, sparse-symbol exclusion, and `<= 250 bp` IEX sanity cap.
 */
export const evaluateV62OpeningQuoteCorroboration = (input: {
  readonly symbol: string
  readonly feed: string | undefined
  readonly observedAt: string
  readonly sessionOpenAt: string
  readonly sessionCloseAt: string
  readonly bar: Bar | undefined
  readonly quote: ObservedSnapshotQuote | undefined
  readonly observedQuote: XenonObservedQuote | null
  readonly trades?: readonly (Pick<IntradayTrade, 'symbol' | 'price' | 'size' | 'eventAt'> &
    Partial<Pick<IntradayTrade, 'ingestedAt'>>)[]
  readonly snapshot?: XenonObservation['snapshot']
  readonly excluded: boolean
  readonly maximumQuoteAgeMs?: number
}): XenonOpeningCorroboration => {
  const uncorroborated = (halfSpreadBps = Number.POSITIVE_INFINITY): XenonOpeningCorroboration => ({
    corroborated: false,
    effectiveHalfSpreadBps: halfSpreadBps,
    effectiveLongTobUsd: 0,
    effectiveShortTobUsd: 0,
    source: 'UNCORROBORATED',
  })

  const { symbol, feed, observedAt, sessionOpenAt, sessionCloseAt, bar, quote, observedQuote, excluded } = input
  const tradePolicy = v59XenonTradeAnchoredEntryPolicy
  if (
    excluded ||
    quote === undefined ||
    observedQuote === null ||
    bar === undefined ||
    !isValidObservedBar(bar) ||
    !tradePolicy.megaCapAdvTierSymbols.includes(symbol) ||
    tradePolicy.excludedSparseSymbols.includes(symbol)
  ) {
    return uncorroborated(observedQuote === null ? Number.POSITIVE_INFINITY : observedQuote.spreadBps * 0.5)
  }

  const effectiveFeed = feed ?? tradePolicy.feed
  if (effectiveFeed !== tradePolicy.feed) {
    return uncorroborated(observedQuote.spreadBps * 0.5)
  }

  const prior1mVolumeShares = Number.isFinite(bar.volume) && bar.volume > 0 ? BigInt(Math.floor(bar.volume)) : 0n
  if (prior1mVolumeShares < BigInt(tradePolicy.minimumPrior1mVolumeSharesForBypass)) {
    return uncorroborated(observedQuote.spreadBps * 0.5)
  }

  const bidMicrosResult = priceNumberToMicros(quote.bidPrice, 'bid', 'DOWN')
  const askMicrosResult = priceNumberToMicros(quote.askPrice, 'ask', 'UP')
  if (Result.isFailure(bidMicrosResult) || Result.isFailure(askMicrosResult)) {
    return uncorroborated(observedQuote.spreadBps * 0.5)
  }
  const bidMicros = bidMicrosResult.success
  const askMicros = askMicrosResult.success
  if (
    bidMicros <= 0n ||
    askMicros < bidMicros ||
    (askMicros - bidMicros) * 20_000n > BigInt(tradePolicy.maximumDisplayedIexSpreadBps) * (askMicros + bidMicros)
  ) {
    return uncorroborated(observedQuote.spreadBps * 0.5)
  }

  const barCloseMicros = usdToMicros(bar.close)
  const observedNanos = parseUtcNanos(observedAt)
  const sessionOpenNanos = parseUtcNanos(sessionOpenAt)
  if (observedNanos === null || sessionOpenNanos === null) {
    return uncorroborated(observedQuote.spreadBps * 0.5)
  }

  // 1. Causal IEX trade-tape corroboration via v59XenonTradeAnchoredEntryPolicy.
  let latestTrade:
    | (Pick<IntradayTrade, 'symbol' | 'price' | 'size' | 'eventAt'> & Partial<Pick<IntradayTrade, 'ingestedAt'>>)
    | undefined
  for (const trade of input.trades ?? []) {
    if (trade.symbol !== symbol) continue
    const eventNanos = parseUtcNanos(trade.eventAt)
    if (eventNanos === null || eventNanos > observedNanos || eventNanos < sessionOpenNanos) continue
    if (trade.ingestedAt !== undefined) {
      const ingestedNanos = parseUtcNanos(trade.ingestedAt)
      if (ingestedNanos === null || ingestedNanos > observedNanos || ingestedNanos < eventNanos) continue
    }
    if (latestTrade === undefined || compareIntradayInstants(latestTrade.eventAt, trade.eventAt) <= 0) {
      latestTrade = trade
    }
  }

  let tradeCorroborated = false
  if (latestTrade !== undefined) {
    const tradeMicrosResult = priceNumberToMicros(latestTrade.price, 'trade', 'NEAREST')
    if (Result.isSuccess(tradeMicrosResult)) {
      const snapshotHasFullTrades =
        input.snapshot !== undefined &&
        Array.isArray(input.snapshot.trades) &&
        input.snapshot.trades.every(
          (t) =>
            'sourceTopic' in t &&
            'sourcePartition' in t &&
            'sourceOffset' in t &&
            typeof t.sourceTopic === 'string' &&
            typeof t.sourcePartition === 'number' &&
            typeof t.sourceOffset === 'string',
        )
      const bucketResult = snapshotHasFullTrades
        ? trailing5sTradeBucketForSymbol(input.snapshot as unknown as StrategyMarketSnapshot, symbol, {
            evaluatedAt: observedAt,
            maximumAgeMs: tradePolicy.maximumTradeAgeMs,
          })
        : Result.succeed(undefined)
      const trailing5sTradeBucket = Result.isSuccess(bucketResult) ? bucketResult.success : undefined
      const anchorDecision = evaluateTradeAnchoredQuoteAnchor({
        policy: tradePolicy,
        observation: {
          symbol,
          feed: effectiveFeed,
          observedAt,
          quote: {
            bidPriceMicros: bidMicros.toString(),
            askPriceMicros: askMicros.toString(),
            eventAt: quote.eventAt,
            ...(quote.ingestedAt === undefined ? {} : { ingestedAt: quote.ingestedAt }),
          },
          freshTrade: {
            priceMicros: tradeMicrosResult.success.toString(),
            eventAt: latestTrade.eventAt,
            ...(latestTrade.ingestedAt === undefined ? {} : { ingestedAt: latestTrade.ingestedAt }),
          },
          completedBarClosePriceMicros: barCloseMicros.toString(),
          prior1mVolumeShares: prior1mVolumeShares.toString(),
          ...(trailing5sTradeBucket === undefined ? {} : { trailing5sTradeBucket }),
        },
      })
      tradeCorroborated = anchorDecision.admitted
    }
  }

  // 2. Causal Webull Nasdaq Basic MQTT corroboration (strict zero-lookahead via buildObservedWebullTapeEvidenceFromManifest).
  let webullCorroborated = false
  let webullHalfSpreadBps: number | undefined
  let webullAskNotionalUsd = 0
  let webullBidNotionalUsd = 0
  const manifestWebull = input.snapshot?.manifest.streaming?.webull
  if (manifestWebull?.mqtt !== undefined) {
    const freshAgeMs =
      input.snapshot?.manifest.maximumQuoteAgeMs ?? input.maximumQuoteAgeMs ?? tradePolicy.maximumQuoteAgeMs
    const snapshotObservedAt = input.snapshot?.manifest.observedAt
    const snapshotObservedNanos = snapshotObservedAt === undefined ? null : parseUtcNanos(snapshotObservedAt)
    const snapshotCausal = snapshotObservedNanos === null || snapshotObservedNanos <= observedNanos
    const webullEvidenceResult = snapshotCausal
      ? buildObservedWebullTapeEvidenceFromManifest({
          feed: effectiveFeed,
          symbol,
          sessionOpenAt,
          sessionCloseAt,
          observedAt: snapshotObservedAt ?? observedAt,
          maximumFreshAgeMs: freshAgeMs,
          manifestWebull,
        })
      : Result.succeed(undefined)
    if (Result.isSuccess(webullEvidenceResult) && webullEvidenceResult.success !== undefined) {
      const ev = webullEvidenceResult.success
      const maxDriftBps = tradePolicy.maximumTradeToBarCloseDriftBps
      if (
        ev.latestQuote !== null &&
        ev.latestQuote.bidPrice !== null &&
        ev.latestQuote.askPrice !== null &&
        ev.latestQuote.bidSize !== null &&
        ev.latestQuote.askSize !== null
      ) {
        const wBid = Number(ev.latestQuote.bidPrice)
        const wAsk = Number(ev.latestQuote.askPrice)
        const wBidSz = Number(ev.latestQuote.bidSize)
        const wAskSz = Number(ev.latestQuote.askSize)
        if (
          Number.isFinite(wBid) &&
          Number.isFinite(wAsk) &&
          Number.isFinite(wBidSz) &&
          Number.isFinite(wAskSz) &&
          wBid > 0 &&
          wAsk >= wBid &&
          wBidSz > 0 &&
          wAskSz > 0
        ) {
          const wMid = 0.5 * (wBid + wAsk)
          const wSpreadBps = ((wAsk - wBid) / wMid) * 10_000
          const wDriftBps = (Math.abs(wMid - bar.close) / bar.close) * 10_000
          if (wSpreadBps <= V62_OPENING_WEBULL_MAX_SPREAD_BPS && wDriftBps <= maxDriftBps) {
            webullCorroborated = true
            webullHalfSpreadBps = wSpreadBps * 0.5
            webullBidNotionalUsd = wBid * wBidSz
            webullAskNotionalUsd = wAsk * wAskSz
          }
        }
      }
      if (!webullCorroborated && ev.latestTick !== null) {
        const tickPx = Number(ev.latestTick.price)
        if (Number.isFinite(tickPx) && tickPx > 0) {
          const tickDriftBps = (Math.abs(tickPx - bar.close) / bar.close) * 10_000
          if (tickDriftBps <= maxDriftBps) {
            webullCorroborated = true
          }
        }
      }
    }
  }

  if (!tradeCorroborated && !webullCorroborated) {
    return uncorroborated(observedQuote.spreadBps * 0.5)
  }

  const barDollarVolumeProxy = bar.close * bar.volume * 0.05
  const effectiveHalfSpreadBps =
    webullHalfSpreadBps !== undefined
      ? Math.min(observedQuote.spreadBps * 0.5, Math.max(webullHalfSpreadBps, 0.2))
      : Math.min(observedQuote.spreadBps * 0.5, tradePolicy.maximumEntryLimitOffsetBps * 0.5)
  const effectiveLongTobUsd = Math.max(observedQuote.askNotionalUsd, webullAskNotionalUsd, barDollarVolumeProxy)
  const effectiveShortTobUsd = Math.max(observedQuote.bidNotionalUsd, webullBidNotionalUsd, barDollarVolumeProxy)
  const source: XenonOpeningCorroboration['source'] =
    tradeCorroborated && webullCorroborated
      ? 'TRADE_AND_WEBULL'
      : tradeCorroborated
        ? 'IEX_TRADE_TAPE'
        : 'WEBULL_NASDAQ_BASIC'
  return {
    corroborated: true,
    effectiveHalfSpreadBps,
    effectiveLongTobUsd,
    effectiveShortTobUsd,
    source,
  }
}

const isFullIntradayBar = (bar: Bar): bar is IntradayBar =>
  bar.provider !== undefined &&
  bar.universeId !== undefined &&
  bar.universeSymbolHash !== undefined &&
  bar.feed !== undefined &&
  bar.marketSession !== undefined &&
  bar.delayClass !== undefined &&
  bar.ingestedAt !== undefined &&
  bar.sourceTopic !== undefined &&
  bar.sourcePartition !== undefined &&
  bar.sourceOffset !== undefined &&
  bar.schemaVersion !== undefined &&
  bar.channel !== undefined &&
  bar.high !== undefined &&
  bar.low !== undefined &&
  bar.vwap !== undefined &&
  bar.tradeCount !== undefined

const extractObservedTechnicalCompleteness = (input: {
  readonly manifest: XenonObservation['snapshot']['manifest']
  readonly bySymbol: ReadonlyMap<string, ReadonlyMap<number, Bar>>
  readonly open: number
  readonly minute: number
  readonly observedAt: string
}): readonly (XenonObservedTechnicalCompleteness | null)[] => {
  const { manifest, bySymbol, open, minute, observedAt } = input
  const features = manifest.streaming?.technical?.features
  if (features === undefined || features.length === 0) return symbols.map(() => null)
  const technicalBySymbol = new Map<string, (typeof features)[number]>()
  for (const entry of features) {
    const symbol = entry.value.material.symbol
    if (!technicalBySymbol.has(symbol)) technicalBySymbol.set(symbol, entry)
  }
  const excludedSymbols = new Set((manifest.candidateExclusions ?? []).map((entry) => entry.symbol))
  const windowEndMs = Date.parse(manifest.rangeEndAt)
  const observedAtMs = Date.parse(observedAt)
  const lastBarAtMs = open + minute * 60_000
  return symbols.map(({ symbol }) => {
    if (excludedSymbols.has(symbol)) return null
    const receipt = technicalBySymbol.get(symbol)
    if (receipt === undefined) return null
    const symbolBars = bySymbol.get(symbol)
    if (symbolBars === undefined) return null
    const latestBar = symbolBars.get(minute)
    if (latestBar === undefined) return null
    const closeMicros = signalPriceMicros(latestBar.close, 'observed closing price')
    if (Result.isFailure(closeMicros) || closeMicros.success <= 0n) return null
    const orderedMinutes = [...symbolBars.keys()].sort((a, b) => a - b)
    const orderedBars: IntradayBar[] = []
    for (const m of orderedMinutes) {
      const bar = symbolBars.get(m)
      if (bar === undefined || !isFullIntradayBar(bar)) return null
      orderedBars.push(bar)
    }
    return computeObservedTechnicalCompleteness({
      technical: receipt.value,
      technicalAvailableAtMs: receipt.availableAtMs,
      symbol,
      sessionDate: manifest.sessionDate,
      windowStartMs: open,
      windowEndMs,
      observedAt,
      observedAtMs,
      lastBarAtMs,
      lastCloseMicros: closeMicros.success,
      hasMinuteGaps: orderedMinutes.length !== minute + 1,
      bars: orderedBars,
    })
  })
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
    if (!isValidObservedBar(bar)) return null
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

export const xenonDecisionWindow = (
  manifest: XenonObservation['snapshot']['manifest'],
  protocol: XenonObservation['protocol'],
  graceMinutes: XenonGraceMinutes,
  schedule?: CompiledSessionSchedule,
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
  const originatingMinute = originatingXenonDecisionMinute(minute, graceMinutes, protocol, totalMinutes, schedule)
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

const observedP2ReferenceNotionalUsd = (symbol: string): number =>
  portfolioRiskClusterForSymbol(symbol) === 'BROAD_INDEX' ? policy.etfCapUsd : policy.p2EquityCapUsd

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
  readonly totalMinutes?: number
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
    totalMinutes,
  } = input
  const cutoffAt = manifest.observedAt ?? manifest.rangeEndAt
  const cutoffNanos = parseUtcNanos(cutoffAt)
  const rangeEndNanos = parseUtcNanos(manifest.rangeEndAt)
  if (cutoffNanos === null || rangeEndNanos === null || cutoffNanos < rangeEndNanos) {
    return `Xenon target ${symbol} lacks a valid observed cutoff timestamp during grace`
  }
  const openNanos = BigInt(open) * 1_000_000n
  const byMinute = new Map<number, Bar>()
  for (const bar of bars) {
    if (bar.symbol !== symbol || !bar.final) continue
    if (bar.marketSession !== undefined && bar.marketSession !== 'regular') continue
    const parsedIndex = (Date.parse(bar.eventAt) - open) / 60_000
    if (
      !Number.isInteger(parsedIndex) ||
      parsedIndex < 0 ||
      parsedIndex > minute ||
      parseUtcNanos(bar.eventAt) !== openNanos + BigInt(parsedIndex) * 60_000_000_000n
    ) {
      continue
    }
    if (bar.ingestedAt !== undefined) {
      const ingestedNanos = parseUtcNanos(bar.ingestedAt)
      if (ingestedNanos === null || ingestedNanos > cutoffNanos) continue
    }
    if (byMinute.has(parsedIndex)) {
      return `Xenon target ${symbol} has invalid or duplicate rolling evidence`
    }
    byMinute.set(parsedIndex, bar)
  }
  const lookbackStartMinute = originatingMinute - rollingXenonSchedule.lookbackMinutes
  const excluded = (manifest.candidateExclusions ?? []).some((entry) => entry.symbol === symbol)
  const effectiveMaxQuoteAgeMs = manifest.maximumQuoteAgeMs ?? protocol?.maximumQuoteAgeMs
  const quote = extractObservedQuote(
    symbol,
    latestQuotes?.[symbol],
    cutoffNanos,
    openNanos,
    effectiveMaxQuoteAgeMs,
    excluded,
  )
  const windowStats = extractObservedWindowStats(byMinute, lookbackStartMinute, minute)
  let atrBps: number | undefined
  if (validHistory(xenonHistory)) {
    const ranges: number[] = []
    let valid = true
    for (const day of xenonHistory) {
      if (day.sessionDate >= manifest.sessionDate) {
        valid = false
        break
      }
      const stats = day.symbols[symbol]
      if (stats === undefined) {
        valid = false
        break
      }
      ranges.push(stats.rangeBps)
    }
    if (valid) atrBps = computeObservedAtr10Bps(ranges, policy.atrLookbackSessions)
  }
  const isV62 = protocol !== undefined && isJevProtocolV62OrNewer(protocol)
  let v62FeeContext: ObservedP2FeeContext | undefined
  if (isV62) {
    if (protocol.executionModel === undefined) {
      return `Xenon target ${symbol} lacks a verified regulatory fee schedule during grace`
    }
    v62FeeContext = {
      feeModel: protocol.executionModel,
      feeAt: manifest.rangeEndAt,
      referenceNotionalUsd: observedP2ReferenceNotionalUsd(symbol),
    }
  }
  return observedP2ContinuationRejection({
    symbol,
    side,
    startClose: byMinute.get(lookbackStartMinute)?.close,
    endClose: byMinute.get(minute)?.close,
    quote,
    windowStats,
    atrBps,
    ...(v62FeeContext === undefined ? {} : { feeContext: v62FeeContext }),
    ...(totalMinutes === undefined
      ? {}
      : {
          remainingHoldMinutes: effectiveXenonHoldMinutes({
            tag: 'P2_MID_SEMI',
            effectiveMinute: minute,
            totalMinutes,
          }),
          baseHoldMinutes: policy.p2MidHoldMinutes,
        }),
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
    readonly selectionExclusions?: readonly ObservedP2SelectionExclusion[]
    readonly rqBps: number | null
    readonly rqBenchmarkAtr10Bps: number | null
    readonly rollingSlotSelection?: RollingSlotAlternativeResult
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
  const window = xenonDecisionWindow(manifest, protocol, graceMinutes, options?.setupSchedule)
  if (Result.isFailure(window)) return Result.fail(window.failure)
  const { open, totalMinutes, minute, originatingMinute } = window.success
  const reentryCutoffAt = manifest.observedAt ?? manifest.rangeEndAt
  let history: SessionReentryHistory | undefined
  if (isXenonSessionReentryGateProtocol(protocol)) {
    const accountId = portfolio?.brokerState.account.accountId
    const resolved = resolveCausalSessionReentry({
      sessionDate,
      ...(accountId === undefined ? {} : { accountId }),
      cutoffAt: reentryCutoffAt,
      cutoffMinute: minute,
      ...(protocol?.executionModel === undefined ? {} : { feeModel: protocol.executionModel }),
      ...(portfolio?.brokerState.orders === undefined ? {} : { brokerOrders: portfolio.brokerState.orders }),
      ...pickSessionReentrySourceOptions(options),
    })
    if (Result.isFailure(resolved)) {
      return invalid(`Session reentry round-trip resolution failed: ${resolved.failure.message}`)
    }
    history = resolved.success
  }
  const admitsReentry = (symbol: string, side: XenonOrderSide): boolean =>
    history === undefined ||
    evaluateResolvedSessionReentryGate({
      history,
      symbol,
      side,
      evaluatedAt: reentryCutoffAt,
      evaluatedMinute: minute,
      policy: defaultSessionReentryPolicy,
    }).admitted
  if (originatingMinute === null) {
    let rollingSlotSelection: RollingSlotAlternativeResult | undefined
    if (options?.rollingSlotAlternative !== undefined) {
      const alt = options.rollingSlotAlternative
      const unchanged = selectRollingSlotAlternative({
        eligibleRollingWindow: false,
        servingAccountId: alt.servingAccountId,
        researchAccountId: alt.researchAccountId,
        questionPolicyHash: alt.questionPolicyHash,
        maxPaidRequestsPerOpportunity: alt.maxPaidRequestsPerOpportunity,
        controlLegs: [],
        rankedPool: [],
      })
      if (Result.isFailure(unchanged)) {
        return invalid(unchanged.failure.message)
      }
      rollingSlotSelection = unchanged.success
    }
    return Result.succeed({
      orders: [],
      fullOriginatingOrders: [],
      featureContexts: [],
      rqBps: null,
      rqBenchmarkAtr10Bps: null,
      ...(rollingSlotSelection === undefined ? {} : { rollingSlotSelection }),
    })
  }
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
  const isV62 = protocol !== undefined && isJevProtocolV62OrNewer(protocol)
  const isV60OrNewer = isPaperXenonV60OrNewerProtocol(protocol) || isV62
  let v62FeeContext: ObservedP2FeeContext | undefined
  const riskMultiplier = effectiveXenonRiskMultiplier(protocol, options?.featureFlags)
  const planner = new XenonIntradayCorePlanner(policy, {
    riskMultiplier,
    ...(isV60OrNewer ? { useStopLimitBracketRiskCapForP2: true } : {}),
  })
  planner.importHistory({ histCloses, histRanges, histDvols, lastSymbols: v52CandidateSymbols })
  planner.onSessionStart({
    date: sessionDate,
    equityUsd,
    equityMicros: BigInt(portfolio.brokerState.account.equityMicros),
    totalMinutes,
    flattenBeforeCloseMinutes: policy.hardFlatBeforeCloseMinutes,
    symbols,
    hasPrevDay: true,
    prevDay: { close: histCloses.at(-1) ?? null, rangeBps: histRanges.at(-1) ?? null },
  })

  const positions: XenonOpenPosition[] = []
  const openBrokerPositions: Pick<
    JevPortfolio['brokerState']['positions'][number],
    'symbol' | 'quantityAtoms' | 'marketPriceMicros'
  >[] = []
  for (const position of portfolio.brokerState.positions) {
    if (BigInt(position.quantityAtoms) === 0n) continue
    const shares = Number(position.quantityAtoms) / Number(quantityScale)
    if (shares === 0) continue
    positions.push({
      symbol: position.symbol,
      side: shares > 0 ? 'LONG' : 'SHORT',
      shares: Math.abs(shares),
      markPrice: Number(position.marketPriceMicros) / 1_000_000,
    })
    openBrokerPositions.push(position)
  }

  const rollingEntry =
    protocol !== undefined &&
    (usesRollingXenon(protocol) || isV62) &&
    isRollingXenonMinute(originatingMinute, totalMinutes)
  const priorProtectedSymbols = verifiedPriorWindowProtectedSymbols({
    protocol,
    portfolio,
    openBrokerPositions,
    xenonFilledSymbols,
    rollingEntry,
    tripleRisk: riskMultiplier === XENON_TRIPLE_RISK_MULTIPLIER,
  })
  const priorProtectedExposures =
    priorProtectedSymbols !== null && priorProtectedSymbols.size > 0
      ? positions
          .filter((position) => priorProtectedSymbols.has(position.symbol))
          .map(({ symbol, side }) => ({ symbol, side }))
      : []
  const phaseTwo = rollingEntry || originatingMinute === policy.p2MidEntryMinute
  const observedRankingEnabled = isV60OrNewer && options?.featureFlags?.xenonObservedRanking === true
  const observedP2Active = phaseTwo && observedRankingEnabled
  if (isV62 && observedP2Active) {
    if (protocol.executionModel === undefined) {
      return invalid('Xenon v62 observed P2 ranking requires a verified execution fee model')
    }
    const feeScheduleResult = equityFeeScheduleAt(protocol.executionModel, manifest.rangeEndAt)
    if (Result.isFailure(feeScheduleResult)) {
      return invalid(
        `Xenon v62 observed P2 ranking lacks a verified regulatory fee schedule for ${manifest.rangeEndAt}`,
      )
    }
    v62FeeContext = { feeModel: protocol.executionModel, feeAt: manifest.rangeEndAt }
  }
  const observedOpeningActive = !phaseTwo && observedRankingEnabled
  const cutoffNanos = observedRankingEnabled ? parseUtcNanos(reentryCutoffAt) : null
  const rangeEndNanos = observedRankingEnabled ? parseUtcNanos(manifest.rangeEndAt) : null
  if (observedRankingEnabled && (cutoffNanos === null || rangeEndNanos === null || cutoffNanos < rangeEndNanos)) {
    return invalid('Invalid cutoff timestamp for Xenon observed ranking')
  }
  const openNanos = BigInt(open) * 1_000_000n
  const iexSource = observedRankingEnabled ? manifestIexSource(manifest) : null
  const indexedBars = indexXenonBarsBySymbol(snapshot.bars, open, openNanos, minute, cutoffNanos, iexSource)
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
    if (priorProtectedSymbols === null) return []
    const reconciled =
      positions.length === xenonFilledSymbols.length + priorProtectedSymbols.size &&
      positions.every(
        (position) =>
          priorProtectedSymbols.has(position.symbol) ||
          (xenonFilledSymbols.includes(position.symbol) &&
            orders.some(
              (order) => order.action === 'ENTER' && order.symbol === position.symbol && order.side === position.side,
            )),
      )
    return reconciled
      ? orders.filter((order) => !xenonFilledSymbols.includes(order.symbol) && !priorProtectedSymbols.has(order.symbol))
      : []
  }

  let bar0ScArray: readonly number[] | null = null
  let orders: readonly XenonPlannedOrder[]
  let fullOriginatingOrders: readonly XenonPlannedOrder[]

  const signalLookbackStartMinute = phaseTwo ? originatingMinute - rollingXenonSchedule.lookbackMinutes : 0
  const hasEligibilityFilter =
    options?.eligibleCandidate !== undefined ||
    options?.eligibleF1Hedge !== undefined ||
    options?.eligibleObservedP2Order !== undefined
  const pinnedSymbols =
    (hasEligibilityFilter || observedRankingEnabled) && xenonFilledSymbols.length > 0
      ? new Set(xenonFilledSymbols)
      : undefined
  const baseEligibleCandidate = options?.eligibleCandidate
  let eligibleCandidate = baseEligibleCandidate
  let classifyIneligible = options?.classifyIneligible
  let observedQuotes: readonly (XenonObservedQuote | null)[] | undefined
  if (observedRankingEnabled && cutoffNanos !== null) {
    const effectiveMaxQuoteAgeMs = manifest.maximumQuoteAgeMs ?? protocol?.maximumQuoteAgeMs
    if (history !== undefined) {
      const upstreamClassify = classifyIneligible
      eligibleCandidate = (symbol, side) => {
        if (baseEligibleCandidate !== undefined && !baseEligibleCandidate(symbol, side)) return false
        return side === undefined || xenonFilledSymbols.includes(symbol) || admitsReentry(symbol, side)
      }
      classifyIneligible = (symbol, side) => {
        const upstream = upstreamClassify?.(symbol, side)
        if (upstream !== undefined) return upstream
        if (!xenonFilledSymbols.includes(symbol) && !admitsReentry(symbol, side)) {
          return { category: 'EXECUTION_CONSTRAINT', detail: 'Session reentry gate blocked this side' }
        }
        return undefined
      }
    }
    const excludedSymbols = new Set((manifest.candidateExclusions ?? []).map((entry) => entry.symbol))
    observedQuotes = symbols.map(({ symbol }) =>
      options?.assumeOpeningQuotesLiquid === true && observedOpeningActive
        ? (() => {
            const close = bySymbol.get(symbol)?.get(originatingMinute)?.close
            if (close === undefined || !Number.isFinite(close) || close <= 0) return null
            return {
              bidPrice: close,
              askPrice: close,
              midPrice: close,
              spreadBps: 0,
              bidNotionalUsd: 1_000_000,
              askNotionalUsd: 1_000_000,
            }
          })()
        : extractObservedQuote(
            symbol,
            latestQuotes?.[symbol],
            cutoffNanos,
            openNanos,
            effectiveMaxQuoteAgeMs,
            excludedSymbols.has(symbol),
          ),
    )
  }
  if (priorProtectedSymbols !== null && priorProtectedSymbols.size > 0) {
    const upstreamEligibleCandidate = eligibleCandidate
    const upstreamClassify = classifyIneligible
    eligibleCandidate = (symbol, side) => {
      if (priorProtectedSymbols.has(symbol)) return false
      return upstreamEligibleCandidate === undefined ? true : upstreamEligibleCandidate(symbol, side)
    }
    classifyIneligible = (symbol, side) => {
      if (priorProtectedSymbols.has(symbol)) {
        return { category: 'OCCUPIED_SYMBOL', detail: 'Symbol is already held in a prior protected position' }
      }
      return upstreamClassify?.(symbol, side)
    }
  }
  let peerResolved = false
  let resolvedPrefer: XenonExposurePreference | null = null
  const preferIndependent: XenonExposurePreference | undefined =
    observedRankingEnabled && originatingMinute !== 1 && protocol !== undefined && options?.peerIndexFor !== undefined
      ? (slots, side, held) => {
          if (slots.length === 0) return []
          if (!peerResolved) {
            peerResolved = true
            const peers = options.peerIndexFor!(signalLookbackStartMinute)
            resolvedPrefer =
              peers == null
                ? null
                : preferIndependentXenonLegs(
                    peers,
                    originatingMinute,
                    phaseTwo,
                    isV62
                      ? v62PortfolioRiskPolicyForRiskScale(riskMultiplier === XENON_TRIPLE_RISK_MULTIPLIER)
                      : portfolioRiskPolicyForProtocol(protocol, riskMultiplier === XENON_TRIPLE_RISK_MULTIPLIER),
                    ...(isV62 ? [protocol] : []),
                  )
          }
          const effectiveHeld = priorProtectedExposures.length === 0 ? held : [...priorProtectedExposures, ...held]
          return resolvedPrefer === null ? slots.map((slot) => slot.leader) : resolvedPrefer(slots, side, effectiveHeld)
        }
      : undefined
  const executionEligibility = {
    ...(preferIndependent === undefined ? {} : { preferIndependent }),
    ...(eligibleCandidate === undefined ? {} : { eligibleCandidate }),
    ...(classifyIneligible === undefined ? {} : { classifyIneligible }),
    ...(pinnedSymbols === undefined ? {} : { pinnedSymbols }),
  }
  let observedP2OrderError: JevContractError | undefined
  let rollingSlotError: JevContractError | undefined
  let rollingSlotSelection: RollingSlotAlternativeResult | undefined
  const occupiedSymbols = new Set<string>([
    ...positions.map((p) => p.symbol),
    ...xenonFilledSymbols,
    ...(priorProtectedSymbols ?? []),
  ])
  const rollingSlotSelectionCallback =
    options?.rollingSlotAlternative === undefined
      ? {}
      : {
          selectRollingCoreAlternative: (
            selectionInput: Parameters<NonNullable<XenonBarInput['selectRollingCoreAlternative']>>[0],
          ) => {
            const alt = options.rollingSlotAlternative!
            const controlSymbols = new Set(selectionInput.controlCoreLegs.map((leg) => leg.sym))
            const result = selectRollingSlotAlternative({
              eligibleRollingWindow: rollingEntry && selectionInput.controlCoreLegs.length > 0,
              servingAccountId: alt.servingAccountId,
              researchAccountId: alt.researchAccountId,
              questionPolicyHash: alt.questionPolicyHash,
              maxPaidRequestsPerOpportunity: alt.maxPaidRequestsPerOpportunity,
              controlLegs: selectionInput.controlCoreLegs.map((leg, index) => ({
                symbol: leg.sym,
                cluster: leg.cluster,
                side: selectionInput.side,
                pinned: leg.pinned,
                priorityRank: index,
              })),
              rankedPool: selectionInput.rankedCoreCandidates
                .filter((leg) => !controlSymbols.has(leg.sym))
                .map((leg) => {
                  const eligible = selectionInput.isCandidateEligible(leg)
                  return {
                    symbol: leg.sym,
                    cluster: leg.cluster,
                    side: selectionInput.side,
                    clockValid: true,
                    inputsAvailable: true,
                    economicsPass: eligible,
                    borrowEligible: true,
                    liquidityPass: true,
                    riskPass: eligible,
                    companionPass: eligible,
                    unoccupied: !occupiedSymbols.has(leg.sym),
                  }
                }),
            })
            if (Result.isFailure(result)) {
              rollingSlotError = new JevContractError({
                message: result.failure.message,
                cause: result.failure,
              })
              return null
            }
            rollingSlotSelection = result.success
            if (
              result.success.status === 'REPLACED_SLOT' &&
              result.success.replacedLeg !== null &&
              result.success.alternativeLeg !== null
            ) {
              return {
                replacedSymbol: result.success.replacedLeg.symbol,
                alternativeSymbol: result.success.alternativeLeg.symbol,
              }
            }
            return null
          },
        }
  const observedP2OrderEligibility =
    observedP2Active && options?.eligibleObservedP2Order !== undefined
      ? {
          eligibleObservedP2Order: (
            order: XenonPlannedEnterOrder,
            pinnedOrders?: readonly XenonPlannedEnterOrder[],
          ): boolean => {
            if (observedP2OrderError !== undefined) return false
            const decision = options.eligibleObservedP2Order!(order, pinnedOrders)
            if (Result.isFailure(decision)) {
              observedP2OrderError = decision.failure
              return false
            }
            return decision.success
          },
        }
      : {}
  const pinnedSides =
    observedOpeningActive && pinnedSymbols !== undefined
      ? new Map(
          positions.filter((position) => pinnedSymbols.has(position.symbol)).map(({ symbol, side }) => [symbol, side]),
        )
      : undefined
  const observedOpeningCorroboration: readonly (XenonOpeningCorroboration | null)[] | undefined =
    isV62 && observedOpeningActive && originatingMinute === 1 && observedQuotes !== undefined
      ? (() => {
          const excludedSymbols = new Set((manifest.candidateExclusions ?? []).map((entry) => entry.symbol))
          const effectiveMaxQuoteAgeMs = manifest.maximumQuoteAgeMs ?? protocol?.maximumQuoteAgeMs
          return symbols.map(({ symbol }, idx) =>
            evaluateV62OpeningQuoteCorroboration({
              symbol,
              feed: manifest.feed,
              observedAt: reentryCutoffAt,
              sessionOpenAt: window.success.session.openAt,
              sessionCloseAt: window.success.session.closeAt,
              bar: bySymbol.get(symbol)?.get(originatingMinute),
              quote: latestQuotes?.[symbol],
              observedQuote: observedQuotes[idx] ?? null,
              ...(snapshot.trades === undefined ? {} : { trades: snapshot.trades }),
              snapshot,
              excluded: excludedSymbols.has(symbol),
              ...(effectiveMaxQuoteAgeMs === undefined ? {} : { maximumQuoteAgeMs: effectiveMaxQuoteAgeMs }),
            }),
          )
        })()
      : undefined
  const observedOpeningInput =
    observedOpeningActive && observedQuotes !== undefined
      ? {
          observedOpeningQuotes: observedQuotes,
          ...(observedOpeningCorroboration === undefined ? {} : { observedOpeningCorroboration }),
          ...(pinnedSides === undefined ? {} : { pinnedSides }),
        }
      : {}
  if (phaseTwo) {
    let observedRankingInput:
      | {
          readonly quotes: readonly (XenonObservedQuote | null)[]
          readonly windowStats: readonly (XenonObservedBarWindowStats | null)[]
          readonly technicalCompleteness: readonly (XenonObservedTechnicalCompleteness | null)[]
          readonly feeContext?: ObservedP2FeeContext
        }
      | undefined
    if (observedP2Active && observedQuotes !== undefined) {
      const windowStats = symbols.map(({ symbol }) => {
        const symbolBars = bySymbol.get(symbol)
        return symbolBars === undefined
          ? null
          : extractObservedWindowStats(symbolBars, signalLookbackStartMinute, originatingMinute)
      })
      const technicalCompleteness = extractObservedTechnicalCompleteness({
        manifest,
        bySymbol,
        open,
        minute,
        observedAt: reentryCutoffAt,
      })
      observedRankingInput = {
        quotes: observedQuotes,
        windowStats,
        technicalCompleteness,
        ...(v62FeeContext === undefined ? {} : { feeContext: v62FeeContext }),
      }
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
      ...observedP2OrderEligibility,
      ...rollingSlotSelectionCallback,
    })
    if (observedP2OrderError !== undefined) return Result.fail(observedP2OrderError)
    if (rollingSlotError !== undefined) return Result.fail(rollingSlotError)
    orders = remainingReconciledBasketOrders(fullOriginatingOrders)
    if (rollingEntry && isV60OrNewer && minute > originatingMinute) {
      // Keep the checkpoint and any fills pinned. Only a pending leg needs
      // to confirm again on this completed bar before requesting an answer.
      if (observedP2Active) {
        const observedAtr10Bps = planner.exportSignalMetrics().atr10Bps
        orders = orders.filter((order) => {
          if (order.action !== 'ENTER') return true
          const bars = bySymbol.get(order.symbol)
          const symbolIndex = symbolIndexByName.get(order.symbol)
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
              ...(v62FeeContext === undefined
                ? {}
                : {
                    feeContext: {
                      ...v62FeeContext,
                      referenceNotionalUsd: observedP2ReferenceNotionalUsd(order.symbol),
                    },
                  }),
              remainingHoldMinutes: effectiveXenonHoldMinutes({
                tag: order.tag,
                effectiveMinute: minute,
                totalMinutes,
              }),
              baseHoldMinutes: policy.p2MidHoldMinutes,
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
    planner.onBar(0, {
      ...opening,
      totalMinutes,
      positions: [],
      ...(observedOpeningActive ? observedOpeningInput : {}),
    })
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
      if (protocol !== undefined && (usesReconciledXenonBaskets(protocol) || isV62) && graceMinutes > 0) {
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
      const closes0to29 = observedOpeningActive
        ? rows.map((row) =>
            Array.from({ length: 30 }, (_, index) => {
              const bar = row.get(index)
              return isValidObservedTradedBar(bar) ? bar.close : null
            }),
          )
        : rows.map((row) => {
            let previous: number | null = null
            return Array.from({ length: 30 }, (_, index) => {
              previous = row.get(index)?.close ?? previous
              return previous
            })
          })
      const w1bOpening = observedOpeningActive
        ? {
            o0: rows.map((row) => {
              const bar = row.get(0)
              return isValidObservedTradedBar(bar) ? bar.open : null
            }),
            c0: rows.map((row) => {
              const bar = row.get(0)
              return isValidObservedTradedBar(bar) ? bar.close : null
            }),
            val0: rows.map((row) => isValidObservedTradedBar(row.get(0))),
          }
        : opening
      const w1bCur29 = observedOpeningActive
        ? {
            totalMinutes,
            cm: rows.map((row) => {
              const bar = row.get(29)
              return isValidObservedTradedBar(bar) ? bar.close : null
            }),
            vm: rows.map((row) => {
              const bar = row.get(29)
              return isValidObservedTradedBar(bar) ? bar.volume : 0
            }),
            valM: rows.map((row) => isValidObservedTradedBar(row.get(29))),
          }
        : current(29)
      const w1bEligibleCandidate =
        observedOpeningActive && minute > originatingMinute
          ? (symbol: string, side?: XenonOrderSide) => {
              if (pinnedSymbols?.has(symbol) === true) return true
              if (!isValidObservedTradedBar(bySymbol.get(symbol)?.get(minute))) return false
              return eligibleCandidate === undefined ? true : eligibleCandidate(symbol, side)
            }
          : eligibleCandidate
      const w1bExecutionEligibility =
        w1bEligibleCandidate === eligibleCandidate
          ? executionEligibility
          : {
              ...executionEligibility,
              ...(w1bEligibleCandidate === undefined ? {} : { eligibleCandidate: w1bEligibleCandidate }),
            }
      if (graceMinutes === 0 && xenonFilledSymbols.length === 0) {
        fullOriginatingOrders = planner.onBar(29, {
          ...w1bOpening,
          ...w1bCur29,
          positions,
          closes0to29,
          ...(isV60OrNewer ? { useBar0ScoresForW1bDrop: true as const } : {}),
          ...w1bExecutionEligibility,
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
              ...w1bOpening,
              ...w1bCur29,
              positions: preWindowPositions,
              closes0to29,
              ...(isV60OrNewer ? { useBar0ScoresForW1bDrop: true as const } : {}),
              ...w1bExecutionEligibility,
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

  if (history !== undefined && orders.some((order) => order.action === 'ENTER')) {
    const admitsOrder = (order: XenonPlannedOrder): boolean =>
      order.action !== 'ENTER' || xenonFilledSymbols.includes(order.symbol) || admitsReentry(order.symbol, order.side)
    fullOriginatingOrders = fullOriginatingOrders.filter(admitsOrder)
    orders = orders.filter(admitsOrder)
  }

  if (isV60OrNewer) {
    const clampOrderHold = (list: readonly XenonPlannedOrder[]): readonly XenonPlannedOrder[] =>
      list.flatMap((order): readonly XenonPlannedOrder[] => {
        if (order.action !== 'ENTER') return [order]
        const maxHoldMinutes = effectiveXenonHoldMinutes({
          tag: order.tag,
          effectiveMinute: minute,
          totalMinutes,
        })
        return maxHoldMinutes > 0 ? [{ ...order, maxHoldMinutes }] : []
      })
    fullOriginatingOrders = clampOrderHold(fullOriginatingOrders)
    orders = clampOrderHold(orders)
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
      if (
        symbolIndex === undefined ||
        meta === undefined ||
        atr10Bps === undefined ||
        (observedRankingEnabled && (!Number.isFinite(atr10Bps) || atr10Bps <= 0)) ||
        originatingBar === undefined
      ) {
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

  const canReconcileObservedP2ShortPeers =
    observedP2Active &&
    observedP2?.side === -1 &&
    priorProtectedSymbols !== null &&
    positions.length === xenonFilledSymbols.length + priorProtectedSymbols.size &&
    positions.every(
      (position) =>
        priorProtectedSymbols.has(position.symbol) ||
        (xenonFilledSymbols.includes(position.symbol) && position.side === 'SHORT'),
    )

  if (options?.rollingSlotAlternative !== undefined && rollingSlotSelection === undefined) {
    const alt = options.rollingSlotAlternative
    const unchanged = selectRollingSlotAlternative({
      eligibleRollingWindow: false,
      servingAccountId: alt.servingAccountId,
      researchAccountId: alt.researchAccountId,
      questionPolicyHash: alt.questionPolicyHash,
      maxPaidRequestsPerOpportunity: alt.maxPaidRequestsPerOpportunity,
      controlLegs: [],
      rankedPool: [],
    })
    if (Result.isFailure(unchanged)) {
      return invalid(unchanged.failure.message)
    }
    rollingSlotSelection = unchanged.success
  }

  const selectionExclusions = planner.exportSelectionExclusions()
  return Result.succeed({
    orders,
    fullOriginatingOrders,
    featureContexts,
    ...(selectionExclusions.length > 0 ? { selectionExclusions } : {}),
    ...(observedP2Active
      ? { observedP2ShortPeers: canReconcileObservedP2ShortPeers ? (observedP2?.shortEligibilitySymbols ?? []) : [] }
      : {}),
    ...(rollingSlotSelection === undefined ? {} : { rollingSlotSelection }),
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

export type ObservedP2SubmitEconomicsOutcome =
  | { readonly admitted: true }
  | {
      readonly admitted: false
      readonly category: 'contract' | 'stale' | 'ineligible'
      readonly kind:
        | ObservedP2LegEconomicsRejectionKind
        | 'INVALID_WINDOW'
        | 'NON_CAUSAL_SNAPSHOT'
        | 'EXCLUDED_CANDIDATE'
        | 'STALE_OR_NON_CAUSAL_QUOTE'
        | 'DUPLICATE_ORIGINATING_BAR'
      readonly message: string
    }

export const evaluateObservedP2SubmitEconomics = (input: {
  readonly symbol: string
  readonly side: XenonOrderSide
  readonly protocol: XenonObservation['protocol']
  readonly decisionManifest: XenonObservation['snapshot']['manifest']
  readonly decisionBars: readonly Bar[]
  readonly pricingManifest: Pick<
    StrategyMarketSnapshot['manifest'],
    'observedAt' | 'maximumQuoteAgeMs' | 'candidateExclusions'
  >
  readonly pricingQuote: ObservedSnapshotQuote | undefined
  readonly maximumQuoteAgeMs?: number
  readonly xenonHistory?: XenonHistory
}): ObservedP2SubmitEconomicsOutcome => {
  const { symbol, side, protocol, decisionManifest, decisionBars, pricingManifest, pricingQuote, xenonHistory } = input
  const window = xenonDecisionWindow(decisionManifest, protocol, 2)
  if (Result.isFailure(window)) {
    return { admitted: false, category: 'contract', kind: 'INVALID_WINDOW', message: window.failure.message }
  }
  const { open, totalMinutes, minute, originatingMinute } = window.success
  if (
    originatingMinute === null ||
    (!isRollingXenonMinute(originatingMinute, totalMinutes) && originatingMinute !== policy.p2MidEntryMinute)
  ) {
    return {
      admitted: false,
      category: 'contract',
      kind: 'INVALID_WINDOW',
      message: `Xenon target ${symbol} lacks a valid originating P2 window`,
    }
  }
  const lookbackStartMinute = originatingMinute - rollingXenonSchedule.lookbackMinutes
  const decisionCutoffNanos = parseUtcNanos(decisionManifest.observedAt ?? decisionManifest.rangeEndAt)
  const decisionRangeEndNanos = parseUtcNanos(decisionManifest.rangeEndAt)
  const pricingCutoffNanos = parseUtcNanos(pricingManifest.observedAt)
  const openNanos = BigInt(open) * 1_000_000n
  if (
    decisionCutoffNanos === null ||
    decisionRangeEndNanos === null ||
    pricingCutoffNanos === null ||
    decisionCutoffNanos < decisionRangeEndNanos ||
    pricingCutoffNanos < decisionCutoffNanos
  ) {
    return {
      admitted: false,
      category: 'contract',
      kind: 'NON_CAUSAL_SNAPSHOT',
      message: `Xenon target ${symbol} has non-causal observation or pricing timestamps`,
    }
  }
  const startEventNanos = openNanos + BigInt(lookbackStartMinute) * 60_000_000_000n
  const endEventNanos = openNanos + BigInt(originatingMinute) * 60_000_000_000n
  let startBar: Bar | undefined
  let endBar: Bar | undefined
  for (const bar of decisionBars) {
    if (bar.symbol !== symbol || !bar.final) continue
    if (bar.marketSession !== undefined && bar.marketSession !== 'regular') continue
    if (bar.ingestedAt !== undefined) {
      const ingestedNanos = parseUtcNanos(bar.ingestedAt)
      if (ingestedNanos === null || ingestedNanos > decisionCutoffNanos) continue
    }
    const eventNanos = parseUtcNanos(bar.eventAt)
    if (eventNanos === null) continue
    if (eventNanos === startEventNanos) {
      if (startBar !== undefined) {
        return {
          admitted: false,
          category: 'contract',
          kind: 'DUPLICATE_ORIGINATING_BAR',
          message: `Xenon target ${symbol} has duplicate originating lookback bars`,
        }
      }
      startBar = bar
    } else if (eventNanos === endEventNanos) {
      if (endBar !== undefined) {
        return {
          admitted: false,
          category: 'contract',
          kind: 'DUPLICATE_ORIGINATING_BAR',
          message: `Xenon target ${symbol} has duplicate originating checkpoint bars`,
        }
      }
      endBar = bar
    }
  }
  if (
    startBar === undefined ||
    endBar === undefined ||
    !Number.isFinite(startBar.close) ||
    startBar.close <= 0 ||
    !Number.isFinite(endBar.close) ||
    endBar.close <= 0 ||
    !Number.isFinite(startBar.volume) ||
    startBar.volume <= 0 ||
    !Number.isFinite(endBar.volume) ||
    endBar.volume <= 0
  ) {
    return {
      admitted: false,
      category: 'contract',
      kind: 'MISSING_ORIGINATING_BARS',
      message: `Xenon target ${symbol} lacks valid originating P2 bar evidence`,
    }
  }
  let atrBps: number | undefined
  if (validHistory(xenonHistory)) {
    const ranges: number[] = []
    let valid = true
    for (const day of xenonHistory) {
      if (day.sessionDate >= decisionManifest.sessionDate) {
        valid = false
        break
      }
      const stats = day.symbols[symbol]
      if (stats === undefined) {
        valid = false
        break
      }
      ranges.push(stats.rangeBps)
    }
    if (valid) atrBps = computeObservedAtr10Bps(ranges, policy.atrLookbackSessions)
  }
  if (atrBps === undefined) {
    return {
      admitted: false,
      category: 'contract',
      kind: 'MISSING_VOLATILITY',
      message: `Xenon target ${symbol} lacks valid volatility history`,
    }
  }
  if ((pricingManifest.candidateExclusions ?? []).some((entry) => entry.symbol === symbol)) {
    return {
      admitted: false,
      category: 'ineligible',
      kind: 'EXCLUDED_CANDIDATE',
      message: `Xenon target ${symbol} is excluded in the pricing snapshot`,
    }
  }
  const effectiveMaxQuoteAgeMs =
    input.maximumQuoteAgeMs ?? pricingManifest.maximumQuoteAgeMs ?? protocol?.maximumQuoteAgeMs
  if (pricingQuote === undefined) {
    return {
      admitted: false,
      category: 'stale',
      kind: 'STALE_OR_NON_CAUSAL_QUOTE',
      message: `Xenon target ${symbol} lacks a submit quote`,
    }
  }
  const eventNanos = parseUtcNanos(pricingQuote.eventAt)
  if (eventNanos === null || eventNanos > pricingCutoffNanos || eventNanos < openNanos) {
    return {
      admitted: false,
      category: 'stale',
      kind: 'STALE_OR_NON_CAUSAL_QUOTE',
      message: `Xenon target ${symbol} submit quote timestamp is non-causal`,
    }
  }
  if (pricingQuote.ingestedAt !== undefined) {
    const ingestedNanos = parseUtcNanos(pricingQuote.ingestedAt)
    if (ingestedNanos === null || ingestedNanos > pricingCutoffNanos || ingestedNanos < eventNanos) {
      return {
        admitted: false,
        category: 'stale',
        kind: 'STALE_OR_NON_CAUSAL_QUOTE',
        message: `Xenon target ${symbol} submit quote ingestion timestamp is non-causal`,
      }
    }
  }
  if (effectiveMaxQuoteAgeMs !== undefined) {
    if (!Number.isFinite(effectiveMaxQuoteAgeMs) || effectiveMaxQuoteAgeMs < 0) {
      return {
        admitted: false,
        category: 'stale',
        kind: 'STALE_OR_NON_CAUSAL_QUOTE',
        message: `Xenon target ${symbol} submit quote age limit is invalid`,
      }
    }
    const maxAgeNanos = Number.isInteger(effectiveMaxQuoteAgeMs)
      ? BigInt(effectiveMaxQuoteAgeMs) * 1_000_000n
      : BigInt(Math.floor(effectiveMaxQuoteAgeMs * 1_000_000))
    if (pricingCutoffNanos - eventNanos > maxAgeNanos) {
      return {
        admitted: false,
        category: 'stale',
        kind: 'STALE_OR_NON_CAUSAL_QUOTE',
        message: `Xenon target ${symbol} submit quote is stale`,
      }
    }
  }
  const observedQuote = extractObservedQuote(
    symbol,
    pricingQuote,
    pricingCutoffNanos,
    openNanos,
    effectiveMaxQuoteAgeMs,
    false,
  )
  const isV62 = protocol !== undefined && isJevProtocolV62OrNewer(protocol)
  let submitV62FeeContext: ObservedP2FeeContext | undefined
  if (isV62) {
    if (protocol.executionModel === undefined) {
      return {
        admitted: false,
        category: 'contract',
        kind: 'INVALID_FEE_SCHEDULE',
        message: `Xenon target ${symbol} lacks a verified execution fee model`,
      }
    }
    submitV62FeeContext = {
      feeModel: protocol.executionModel,
      feeAt: pricingManifest.observedAt,
      referenceNotionalUsd: observedP2ReferenceNotionalUsd(symbol),
    }
  }
  const evaluation = evaluateObservedP2LegEconomics({
    symbol,
    side,
    startClose: startBar.close,
    endClose: endBar.close,
    quote: observedQuote,
    atrBps,
    ...(submitV62FeeContext === undefined ? {} : { feeContext: submitV62FeeContext }),
    remainingHoldMinutes: effectiveXenonHoldMinutes({
      tag: 'P2_MID_SEMI',
      effectiveMinute: minute,
      totalMinutes,
    }),
    baseHoldMinutes: policy.p2MidHoldMinutes,
  })
  if (!evaluation.admitted) {
    return {
      admitted: false,
      category: evaluation.kind === 'INVALID_FEE_SCHEDULE' ? 'contract' : 'ineligible',
      kind: evaluation.kind,
      message: evaluation.reason,
    }
  }
  return { admitted: true }
}
