import {
  BaynFeatureFlagsSchema,
  formatRecordedEntryFeatureFlags,
  hasEnabledBaynFeatureFlag,
  recordedEntryFeatureFlagsToSnapshot,
  type BaynFeatureFlags,
} from '../feature-flags/catalog'
import { hasCompleteObstructionWindow } from './target-obstruction'
import {
  equityMacroContext,
  shortLiquidityGatePolicyForProtocol,
  tradeAnchoredEntryPolicyForProtocol,
} from './v47-equity-policy'
import {
  hasEquityShortProtocol,
  isJevProtocolV58,
  isJevProtocolV59,
  isJevProtocolV60OrNewer,
  isJevProtocolV62OrNewer,
  usesSetupPolicyBinding,
  usesTimedAlphaFilter,
  usesXenonExecutionParityV2,
  usesXenonJevSystemOneFilter,
  hasCompositeEntryProtocol,
} from './protocol-features'
import { computeCausalSessionVwap } from './annotated-chart-renderer'
import { isPaperXenonV60OrNewerProtocol } from './xenon-rolling-flags'
import {
  hashRecordedEntryFlags,
  hashXenonCompanionSet,
  hashXenonSetupProposal,
  makeJevSetupProposalBinding,
  servingPolicyHashForCompiledPolicy,
} from './setup-binding'
import type { SetupCandidateNumericalContext } from './setup-candidate'
import { v60OrderFlowXenonJevPolicyHash } from './v59-xenon-prompt'
import { v62XenonJevPolicyHash } from './v62-xenon-prompt'
import { classifyV60EntrySemantics } from './v60-xenon-evidence'
import { isDormantV62XenonProtocol, usesXenonVetoes } from './protocol-schema'
import { maximumUnverifiedGap, type XenonHistory } from './xenon-history'
import {
  evaluateXenonPlanWithFullBasket,
  originatingXenonDecisionMinute,
  xenonDecisionWindow,
  xenonEntryOrdersWithFeatures,
  type XenonCandidateFeatureContext,
  type XenonSignalOptions,
} from './xenon-signals'
import type {
  ObservedP2ExclusionCategory,
  ObservedP2SelectionExclusion,
} from '../strategy/xenon-intraday-core/observed-ranking'
import { incumbentXenonServingPolicy } from './setups/incumbent'
import { boundAdmittedSetupGroups, lookupSetupByTag, resolveSetupGroupConflicts } from './setups/registry'
import { compileSetupSchedule, originatingMinuteForSetup } from './setups/schedule'
import type {
  AnySetupDefinition,
  CompiledServingPolicy,
  DispatchedSetupProposalLeg,
  ProposalBatch,
  ProposalLeg,
  SetupProposalContext,
} from './setups/types'
import { usdToMicros, type XenonOrderSide } from '../strategy/xenon-intraday-core/signals'
import {
  defaultXenonIntradayCorePolicy,
  isRollingXenonMinute,
  xenonWaveBaseHoldMinutes,
} from '../strategy/xenon-intraday-core/policy'
import { canFundV60ObservedOrder, priceXenonEntry, type PricedXenonEntry } from './xenon-orders'
import { entryCapacity } from './entry-capacity'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import type { XenonV59CandidateNumericalContext } from './v59-xenon-candidate-request'
import { tapeContextForCandidate, tapeContextWithOrderFlowForCandidate } from './xenon-tape-context'
import { usesXenonCompletedOrderFlow } from './protocol-schema'
import { buildCompleted5sOrderFlowEvidence } from './xenon-order-flow'
import { buildObservedTaSignalEvidenceFromManifest, classifyTaSignalsContext } from './xenon-ta-signals'
import { buildObservedWebullTapeEvidenceFromManifest, classifyWebullTapeContext } from './xenon-webull-tape'
import {
  extractObservedBenchmarkTechnicalEvidence,
  marketContextForCandidate,
  marketContextWithBenchmarkTechnicalForCandidate,
  observedEquityMacroContext,
  sessionMarketContext,
} from './xenon-market-context'
import {
  computeObservedMarketBarContext,
  observedMarketForCandidate,
  parseUtcNanos,
  type ObservedMarketQuoteInput,
} from './xenon-observed-market'
import { buildPeerContextIndex, peerContextFromIndex, type PeerContextIndex } from './xenon-peer-context'
import type { XenonOrderTag } from './v59-xenon-jev-questions'
import { regularEquitySessions } from '../market-hours'
import { effectiveCryptoFeeTier } from '../broker/crypto-fees'
import {
  defaultSessionReentryPolicy,
  evaluateResolvedSessionReentryGate,
  isXenonSessionReentryGateProtocol,
  resolveCausalSessionReentry,
  pickSessionReentrySourceOptions,
  type SessionReentrySourceOptions,
} from './session-reentry-policy'
import { jevMarketForSymbol } from './markets'
import { isContinuousMarket } from '../market-hours'
import { rollingValues } from '../market-data/features/native-feature'
import { intradayInstantNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import { compareRecords } from '../market-data/intraday/verification'
import { missingMinuteBars } from '../market-data/streaming/inputs'
import { isCryptoMarketFeature } from '../market-data/features/crypto-contract'
import { marketHistoryMinutes } from '../market-data/history'
import { utcInstantFromEpochMillis } from '../time'
import { createInternalSlot } from '../internal-brand'
import { isFrozenEvidence } from '../immutable-evidence'
import { Result, Schema } from 'effect'

import {
  matchesObservedIexSource,
  signalIndicatorName,
  signalPriceMicros,
  signalWindowStatistics,
} from './signal-window'
import { priceNumberToMicros } from '../strategy/execution-model/fixed-point'
import { type StrategyMarketSnapshot, type VerifiedStrategyMarketSnapshot } from '../market-data/streaming/snapshot'

import {
  IntradayBenchmarkEvidencePolicy,
  type IntradayRecordIdentity,
  usesCompletedBarBenchmark,
  usesOptionalSpyBars,
  usesWindowTradeEvidence,
  usesOptionalTradeEvidence,
} from '../market-data/intraday/model'
import { intradayAgeNanos } from '../market-data/intraday/time'
import { canonicalHashV1Result } from '../hash'
import { quantityFromNumber } from '../quantity'
import { strictParseOptions } from '../schemas'
import { JevContractError } from './contract'
import {
  EntryAblationSelection,
  prepareEntryInferenceInput,
  verifyEntryInferenceSource,
  type EntryInferenceMaterial,
} from './entry-inference-input'
import { instrumentMarket, MarketKind } from '../instruments'
import {
  JevBatchPlanSchema,
  JevBatchPlanVersion,
  JevCandidateExclusionSchema,
  JevCandidatePlanStatus,
  JevEntryExclusion,
  isVerifiedJevBatchPlan,
  prepareJevBatchPlan,
  type JevBatchPlan,
  type PreparedJevBatchCandidate,
  type PreparedJevBatchPlan,
} from './batch'
import { decodeJevEvaluationRequest, prepareJevEvaluationRequest, type JevEvaluationRequest } from './evidence'
import {
  isOwnedJevObservation,
  reproduceDecodedJevCandidateObservation,
  reproduceJevCandidateObservation,
  type OwnedJevObservation,
} from './observation'
import { JevPurpose, type JevPortfolio } from './portfolio'
import {
  hasPostStopCooldownProtocol,
  hasShortBidDepthGateProtocol,
  type JevProtocol,
  type JevProtocolMaterial,
} from './protocol'
import {
  buildV60EntryExecutionContext,
  jevEntryEconomics,
  jevV60EntryEconomics,
  type V60SpreadAdmissionMode,
} from './entry-economics'
import { jevEntryQuoteIsFresh } from './exit'
import {
  isSideInPostStopCooldown,
  postStopCooldownWindowForProtocol,
  symbolPostStopCooldownSides,
} from './session-stop-cooldown'
import { formatWebullEntryContext, indexWebullEntryBars } from './webull-entry-context'
import type { ObservedWebullBar } from '../market-data/streaming/webull-projection'
import { equityShortIsEligible, type EquityShortEligibility } from '../execution/equity-short'
import { equityClockSession } from '../equity-hours'
import { regularEquitySessionCloseAt } from '../market-hours'
import {
  evaluateTradeAnchoredQuoteAnchor,
  isTradeAnchoredEntryPolicyV2,
  type AnyTradeAnchoredEntryPolicy,
} from './trade-anchored-entry'
import { trailing5sTradeBucketForSymbol } from './trade-anchored-snapshot'
import { compareCodePoint } from '../compare'

const unavailable = (message: string) => Result.fail(new JevContractError({ message }))
const decodeCandidateExclusion = Schema.decodeUnknownResult(JevCandidateExclusionSchema, strictParseOptions)
const decodeBatchPlan = Schema.decodeUnknownResult(JevBatchPlanSchema, strictParseOptions)

type SnapshotBar = StrategyMarketSnapshot['bars'][number]
type SnapshotTrade = StrategyMarketSnapshot['trades'][number]
type SnapshotFeature = StrategyMarketSnapshot['manifest']['streaming']['features'][number]
type SnapshotTechnicalFeature = NonNullable<
  StrategyMarketSnapshot['manifest']['streaming']['technical']
>['features'][number]
type SnapshotCandidateExclusion = NonNullable<StrategyMarketSnapshot['manifest']['candidateExclusions']>[number]

interface SymbolBarSeries {
  readonly bars: readonly SnapshotBar[]
  readonly eventMs: readonly number[]
  readonly byEventAt: ReadonlyMap<string, SnapshotBar>
  readonly byEventMs: ReadonlyMap<number, SnapshotBar>
}

interface SnapshotSignalIndex {
  readonly barsRef: StrategyMarketSnapshot['bars']
  readonly barsLength: number
  readonly tradesRef: StrategyMarketSnapshot['trades']
  readonly tradesLength: number
  readonly manifestRef: StrategyMarketSnapshot['manifest']
  readonly symbols: ReadonlySet<string>
  readonly exclusionsBySymbol: ReadonlyMap<string, SnapshotCandidateExclusion>
  readonly excludedSymbolSet: ReadonlySet<string>
  readonly featuresBySymbol: ReadonlyMap<string, SnapshotFeature>
  readonly technicalBySymbol: ReadonlyMap<string, SnapshotTechnicalFeature>
  readonly rangeStartMs: number
  readonly rangeEndMs: number
  readonly observedMs: number
  barsBySymbol: ReadonlyMap<string, SymbolBarSeries> | undefined
  latestTradeBySymbol: ReadonlyMap<string, SnapshotTrade> | undefined
  webullBarsResult: Result.Result<ReadonlyMap<string, ObservedWebullBar> | null, JevContractError> | undefined
  equityMacroContextResult:
    | Result.Result<
        Result.Result.Success<ReturnType<typeof equityMacroContext>>,
        JevContractError | Result.Result.Failure<ReturnType<typeof signalPriceMicros>>
      >
    | undefined
  observedMacroContextResult: SnapshotSignalIndex['equityMacroContextResult']
  peerContextIndexes: Map<string, PeerContextIndex | null> | undefined
}

// Pure read-time memoization cache keyed by already-frozen StrategyMarketSnapshot references.
const snapshotSignalIndexes = new WeakMap<StrategyMarketSnapshot, SnapshotSignalIndex>()

const buildSnapshotSignalIndex = (snapshot: StrategyMarketSnapshot): SnapshotSignalIndex => {
  const { manifest } = snapshot
  const symbols = new Set(manifest.symbols)
  const exclusionsBySymbol = new Map<string, SnapshotCandidateExclusion>()
  for (const entry of manifest.candidateExclusions ?? []) {
    if (!exclusionsBySymbol.has(entry.symbol)) exclusionsBySymbol.set(entry.symbol, entry)
  }
  const featuresBySymbol = new Map<string, SnapshotFeature>()
  for (const entry of manifest.streaming.features) {
    const symbol = entry.value.material.symbol
    if (!featuresBySymbol.has(symbol)) featuresBySymbol.set(symbol, entry)
  }
  const technicalBySymbol = new Map<string, SnapshotTechnicalFeature>()
  for (const entry of manifest.streaming.technical?.features ?? []) {
    const symbol = entry.value.material.symbol
    if (!technicalBySymbol.has(symbol)) technicalBySymbol.set(symbol, entry)
  }
  return {
    barsRef: snapshot.bars,
    barsLength: snapshot.bars.length,
    tradesRef: snapshot.trades,
    tradesLength: snapshot.trades.length,
    manifestRef: manifest,
    symbols,
    exclusionsBySymbol,
    excludedSymbolSet: new Set(exclusionsBySymbol.keys()),
    featuresBySymbol,
    technicalBySymbol,
    rangeStartMs: Date.parse(manifest.rangeStartAt),
    rangeEndMs: Date.parse(manifest.rangeEndAt),
    observedMs: Date.parse(manifest.observedAt),
    barsBySymbol: undefined,
    latestTradeBySymbol: undefined,
    webullBarsResult: undefined,
    equityMacroContextResult: undefined,
    observedMacroContextResult: undefined,
    peerContextIndexes: undefined,
  }
}

const indexedBarsBySymbol = (
  snapshot: StrategyMarketSnapshot,
  index: SnapshotSignalIndex,
): ReadonlyMap<string, SymbolBarSeries> => {
  if (index.barsBySymbol !== undefined) return index.barsBySymbol
  const groupedBars = new Map<string, SnapshotBar[]>()
  for (const bar of snapshot.bars) {
    let list = groupedBars.get(bar.symbol)
    if (list === undefined) {
      list = []
      groupedBars.set(bar.symbol, list)
    }
    list.push(bar)
  }
  const barsBySymbol = new Map<string, SymbolBarSeries>()
  for (const [symbol, list] of groupedBars) {
    let alreadySorted = true
    for (let i = 1; i < list.length; i += 1) {
      if (list[i - 1]!.eventAt > list[i]!.eventAt) {
        alreadySorted = false
        break
      }
    }
    if (!alreadySorted) list.sort((a, b) => compareCodePoint(a.eventAt, b.eventAt))
    const eventMs: number[] = Array.from({ length: list.length })
    const byEventAt = new Map<string, SnapshotBar>()
    const byEventMs = new Map<number, SnapshotBar>()
    for (let i = 0; i < list.length; i += 1) {
      const bar = list[i]!
      const ms = Date.parse(bar.eventAt)
      eventMs[i] = ms
      if (!byEventAt.has(bar.eventAt)) byEventAt.set(bar.eventAt, bar)
      if (!byEventMs.has(ms)) byEventMs.set(ms, bar)
    }
    barsBySymbol.set(symbol, { bars: list, eventMs, byEventAt, byEventMs })
  }
  index.barsBySymbol = barsBySymbol
  return barsBySymbol
}

const indexedLatestTrades = (
  snapshot: StrategyMarketSnapshot,
  index: SnapshotSignalIndex,
): ReadonlyMap<string, SnapshotTrade> => {
  if (index.latestTradeBySymbol !== undefined) return index.latestTradeBySymbol
  const latestTradeBySymbol = new Map<string, SnapshotTrade>()
  for (const trade of snapshot.trades) {
    const current = latestTradeBySymbol.get(trade.symbol)
    if (current === undefined || compareRecords(current, trade) <= 0) {
      latestTradeBySymbol.set(trade.symbol, trade)
    }
  }
  index.latestTradeBySymbol = latestTradeBySymbol
  return latestTradeBySymbol
}

const signalIndexFor = (snapshot: StrategyMarketSnapshot): SnapshotSignalIndex => {
  // Only memoize across calls for deeply frozen immutable snapshots.
  if (!isFrozenEvidence(snapshot)) return buildSnapshotSignalIndex(snapshot)
  const cached = snapshotSignalIndexes.get(snapshot)
  if (
    cached !== undefined &&
    cached.barsRef === snapshot.bars &&
    cached.barsLength === snapshot.bars.length &&
    cached.tradesRef === snapshot.trades &&
    cached.tradesLength === snapshot.trades.length &&
    cached.manifestRef === snapshot.manifest
  ) {
    return cached
  }
  const built = buildSnapshotSignalIndex(snapshot)
  snapshotSignalIndexes.set(snapshot, built)
  return built
}

const observedIexTime = (record: IntradayRecordIdentity, symbol: string, index: SnapshotSignalIndex): bigint | null => {
  const manifest = index.manifestRef
  const event = parseUtcNanos(record.eventAt)
  const ingested = parseUtcNanos(record.ingestedAt)
  const cutoff = millisecondsAsNanos(index.observedMs)
  if (
    record.symbol !== symbol ||
    !index.symbols.has(symbol) ||
    record.marketSession !== 'regular' ||
    !matchesObservedIexSource(record, manifest) ||
    event === null ||
    event < millisecondsAsNanos(index.rangeStartMs) ||
    event > cutoff ||
    ingested === null ||
    ingested > cutoff
  )
    return null
  return event
}

const indexedEquityMacroContext = (snapshot: StrategyMarketSnapshot, index: SnapshotSignalIndex, observed: boolean) => {
  const key = observed ? 'observedMacroContextResult' : 'equityMacroContextResult'
  if (index[key] !== undefined) return index[key]
  const computed = Result.gen(function* () {
    const spy = indexedBarsBySymbol(snapshot, index).get('SPY')?.bars ?? []
    if (observed) {
      const regularSession = isContinuousMarket(snapshot.manifest.calendar)
        ? undefined
        : regularEquitySessions(snapshot.manifest.calendar).find(
            (entry) => entry.date === snapshot.manifest.sessionDate,
          )
      return regularSession === undefined
        ? Result.getOrThrow(equityMacroContext([], snapshot.manifest.observedAt))
        : observedEquityMacroContext({
            bars: spy,
            source: snapshot.manifest,
            eligibleSymbols: index.symbols,
            excludedSymbols: index.excludedSymbolSet,
            sessionOpenAt: regularSession.openAt,
            sessionCloseAt: regularSession.closeAt,
            rangeEndAt: snapshot.manifest.rangeEndAt,
            observedAt: snapshot.manifest.observedAt,
            minimumWatermarkLagMs: snapshot.manifest.minimumWatermarkLagMs,
          })
    }
    const spyBars = yield* Result.all(
      spy.map((bar) =>
        signalPriceMicros(bar.close, 'SPY close').pipe(
          Result.map((close) => ({
            symbol: bar.symbol,
            barStartAt: bar.eventAt,
            closePriceMicros: close.toString(),
          })),
        ),
      ),
    )
    return yield* equityMacroContext(spyBars, snapshot.manifest.observedAt)
  })
  index[key] = computed
  return computed
}

export const indexedXenonPeers = (
  snapshot: StrategyMarketSnapshot,
  {
    signalLookbackStartMinute: startMinute,
    signalMinute: endMinute,
  }: Pick<XenonCandidateFeatureContext, 'signalLookbackStartMinute' | 'signalMinute'>,
  index = signalIndexFor(snapshot),
) => {
  let indexes = index.peerContextIndexes
  if (indexes === undefined) {
    indexes = new Map()
    index.peerContextIndexes = indexes
  }
  const key = `${startMinute}|${endMinute}`
  let peerIndex = indexes.get(key)
  if (peerIndex === undefined) {
    peerIndex = buildPeerContextIndex({
      source: snapshot.manifest,
      sessionOpenAt: snapshot.manifest.rangeStartAt,
      windowEndMs: index.rangeEndMs,
      observedAt: snapshot.manifest.observedAt,
      startMinute,
      endMinute,
      eligibleSymbols: snapshot.manifest.symbols,
      excludedSymbols: index.excludedSymbolSet,
      bars: snapshot.bars,
    })
    indexes.set(key, peerIndex)
  }
  return peerIndex
}

const indexedWebullEntryContext = (snapshot: StrategyMarketSnapshot, index: SnapshotSignalIndex, symbol: string) => {
  if (index.webullBarsResult === undefined) {
    index.webullBarsResult = indexWebullEntryBars(snapshot, index.rangeEndMs, index.observedMs)
  }
  return index.webullBarsResult.pipe(
    Result.map((bySymbol) =>
      bySymbol === null
        ? null
        : formatWebullEntryContext(bySymbol.get(symbol), symbol, snapshot.manifest.rangeEndAt, index.rangeEndMs),
    ),
  )
}

export const jevEntryQuoteExclusion = (
  quote: NonNullable<StrategyMarketSnapshot['latestQuotes'][string]>,
  maximumEntrySpreadBps?: number,
) =>
  Result.gen(function* () {
    const bid = yield* priceNumberToMicros(quote.bidPrice, 'bid', 'DOWN')
    const ask = yield* priceNumberToMicros(quote.askPrice, 'ask', 'UP')
    const spreadCap = maximumEntrySpreadBps ?? jevMarketForSymbol(quote.symbol).maximumEntrySpreadBps
    if ((ask - bid) * 20_000n > BigInt(spreadCap) * (ask + bid)) return JevEntryExclusion.Spread
    if (quote.bidSize <= 0 || quote.askSize <= 0) return JevEntryExclusion.DisplayedSize
    return null
  })

export const prior1mBarVolumeWholeShares = (volume: number | undefined): string =>
  volume !== undefined && Number.isFinite(volume) && volume > 0 ? BigInt(Math.floor(volume)).toString() : '0'

/**
 * Free-plan IEX trade-anchored quote screening used on v46/v47 equity protocols.
 * Recovers wide IEX spreads up to `policy.maximumDisplayedIexSpreadBps` when a fresh executed
 * trade agrees with the completed 1m bar close within `maximumTradeToBarCloseDriftBps`.
 */
export const jevTradeAnchoredQuoteExclusion = (input: {
  readonly snapshot: StrategyMarketSnapshot
  readonly symbol: string
  readonly policy?: AnyTradeAnchoredEntryPolicy
}) =>
  Result.gen(function* () {
    const { snapshot, symbol, policy } = input
    const quote = snapshot.latestQuotes[symbol]
    if (quote === undefined) return JevEntryExclusion.Spread
    if (quote.bidSize <= 0 || quote.askSize <= 0) return JevEntryExclusion.DisplayedSize
    const maxQuoteAgeMs = policy?.maximumQuoteAgeMs ?? snapshot.manifest.maximumQuoteAgeMs
    if (!jevEntryQuoteIsFresh(quote, snapshot.manifest.observedAt, maxQuoteAgeMs)) {
      return JevEntryExclusion.Spread
    }
    // Tight quotes within the normal flat spread cap pass natively without requiring a fresh trade print.
    if ((yield* jevEntryQuoteExclusion(quote, policy?.baselineFlatSpreadCapBps)) === null) return null
    const index = signalIndexFor(snapshot)
    const latestTrade = indexedLatestTrades(snapshot, index).get(symbol)
    if (latestTrade === undefined) return JevEntryExclusion.Spread
    const latestBar = indexedBarsBySymbol(snapshot, index)
      .get(symbol)
      ?.byEventMs.get(index.rangeEndMs - 60_000)
    if (latestBar === undefined) return JevEntryExclusion.Spread
    const bid = yield* priceNumberToMicros(quote.bidPrice, 'bid', 'DOWN')
    const ask = yield* priceNumberToMicros(quote.askPrice, 'ask', 'UP')
    const trade = yield* priceNumberToMicros(latestTrade.price, 'trade', 'NEAREST')
    const barClose = yield* priceNumberToMicros(latestBar.close, 'bar close', 'NEAREST')
    const useV2 = policy !== undefined && isTradeAnchoredEntryPolicyV2(policy)
    const trailing5sTradeBucket = useV2
      ? yield* trailing5sTradeBucketForSymbol(snapshot, symbol, { maximumAgeMs: policy.maximumTradeAgeMs })
      : undefined
    const decision = yield* Result.try({
      try: () =>
        evaluateTradeAnchoredQuoteAnchor({
          observation: {
            symbol,
            feed: snapshot.manifest.feed,
            observedAt: snapshot.manifest.observedAt,
            quote: {
              bidPriceMicros: bid.toString(),
              askPriceMicros: ask.toString(),
              eventAt: quote.eventAt,
              ...(quote.ingestedAt === undefined ? {} : { ingestedAt: quote.ingestedAt }),
            },
            freshTrade: {
              priceMicros: trade.toString(),
              eventAt: latestTrade.eventAt,
              ...(latestTrade.ingestedAt === undefined ? {} : { ingestedAt: latestTrade.ingestedAt }),
            },
            completedBarClosePriceMicros: barClose.toString(),
            ...(useV2 ? { prior1mVolumeShares: prior1mBarVolumeWholeShares(latestBar.volume) } : {}),
            ...(trailing5sTradeBucket === undefined ? {} : { trailing5sTradeBucket }),
          },
          ...(policy === undefined ? {} : { policy }),
        }),
      catch: (cause) =>
        new JevContractError({ message: `Trade-anchored quote anchor evaluation failed for ${symbol}`, cause }),
    })
    return decision.admitted ? null : JevEntryExclusion.Spread
  })

const pricingAgeMs = (snapshot: StrategyMarketSnapshot, eventAt: string) =>
  Number(intradayAgeNanos(snapshot.manifest.observedAt, eventAt)) / 1_000_000

export const jevStalePricingSymbols = (snapshot: VerifiedStrategyMarketSnapshot) => {
  const index = signalIndexFor(snapshot)
  const latestTrades = indexedLatestTrades(snapshot, index)
  return snapshot.manifest.symbols.filter((symbol) => {
    if (index.exclusionsBySymbol.has(symbol)) return false
    if (usesCompletedBarBenchmark(snapshot.manifest, symbol) || usesOptionalSpyBars(snapshot.manifest, symbol))
      return false
    const quote = snapshot.latestQuotes[symbol]
    const trade = latestTrades.get(symbol)
    const pricingEvidence = usesWindowTradeEvidence(snapshot.manifest, symbol) ? [quote] : [quote, trade]
    return pricingEvidence.some(
      (entry) => entry !== undefined && pricingAgeMs(snapshot, entry.eventAt) > snapshot.manifest.maximumQuoteAgeMs,
    )
  })
}

const jevBarSignalFor = (
  snapshot: StrategyMarketSnapshot,
  symbol: string,
  index: SnapshotSignalIndex = signalIndexFor(snapshot),
  observedXenon = false,
) =>
  Result.gen(function* () {
    const manifest = snapshot.manifest
    const rolling = index.featuresBySymbol.get(symbol)
    const series = indexedBarsBySymbol(snapshot, index).get(symbol)
    if (!index.symbols.has(symbol) || rolling === undefined || series === undefined || series.bars.length === 0)
      return yield* unavailable('Jev benchmark requires verified rolling features and completed bars')
    const { bars: rawBars, eventMs: rawEventMs } = series
    const rangeEndMs = index.rangeEndMs
    let bars: readonly SnapshotBar[] = rawBars
    let eventMs: readonly number[] = rawEventMs
    if (observedXenon) {
      const filteredBars: SnapshotBar[] = []
      const filteredEventMs: number[] = []
      for (let i = 0; i < rawBars.length; i += 1) {
        const bar = rawBars[i]!
        const ms = rawEventMs[i]!
        if (
          bar.final &&
          ms >= index.rangeStartMs &&
          ms < rangeEndMs &&
          observedIexTime(bar, symbol, index) === millisecondsAsNanos(ms)
        ) {
          filteredBars.push(bar)
          filteredEventMs.push(ms)
        }
      }
      if (filteredBars.length === 0)
        return yield* unavailable('Jev benchmark requires verified rolling features and completed bars')
      bars = filteredBars
      eventMs = filteredEventMs
    }
    const technical = index.technicalBySymbol.get(symbol)
    const recordedTechnicalValues = isCryptoMarketFeature(rolling.value)
      ? rolling.value.material.technical
      : technical?.value.material.values
    const technicalValues =
      recordedTechnicalValues === undefined
        ? null
        : Object.fromEntries(
            Object.entries(recordedTechnicalValues).map(([name, scalar]) => [
              signalIndicatorName(name),
              { status: scalar.status, value: scalar.value === null ? null : Number(scalar.value) / 1_000_000 },
            ]),
          )
    const equityMaxWindowMs = marketHistoryMinutes[MarketKind.Equity] * 60_000
    const chartWindowStartMs =
      manifest.feed !== 'us' && rangeEndMs - index.rangeStartMs > equityMaxWindowMs
        ? Math.max(index.rangeStartMs, rangeEndMs - equityMaxWindowMs)
        : index.rangeStartMs
    const chartStartAt =
      chartWindowStartMs === index.rangeStartMs ? manifest.rangeStartAt : utcInstantFromEpochMillis(chartWindowStartMs)
    const sliceStart =
      chartWindowStartMs === index.rangeStartMs ? 0 : eventMs.findIndex((ms) => ms >= chartWindowStartMs)
    const windowBars = sliceStart <= 0 ? (sliceStart < 0 ? [] : bars) : bars.slice(sliceStart)
    const windowEventMs = sliceStart <= 0 ? (sliceStart < 0 ? [] : eventMs) : eventMs.slice(sliceStart)
    const first = windowBars[0]
    const last = windowBars[windowBars.length - 1]
    if (first === undefined || last === undefined) return yield* unavailable('Jev rolling signal window is empty')
    if (windowEventMs[windowBars.length - 1] !== rangeEndMs - 60_000)
      return yield* unavailable('Jev signals require the latest completed minute')
    const isCrypto = isCryptoMarketFeature(rolling.value)
    let cryptoHigh = -Infinity
    let cryptoLow = Infinity
    let cryptoVolume = 0
    const bars1m = Array.from({ length: windowBars.length }, (_, i) => {
      const bar = windowBars[i]!
      const ms = windowEventMs[i]!
      if (isCrypto) {
        if (bar.high > cryptoHigh) cryptoHigh = bar.high
        if (bar.low < cryptoLow) cryptoLow = bar.low
        cryptoVolume += bar.volume
      }
      return {
        minuteBeforeWindowEnd: (rangeEndMs - ms) / 60_000,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: bar.volume,
        vwap: bar.vwap,
        tradeCount: bar.tradeCount,
      }
    })
    const values = isCrypto
      ? {
          reference: first.open,
          high: cryptoHigh,
          low: cryptoLow,
          volume: cryptoVolume,
        }
      : rollingValues(rolling.value)
    return {
      prices: {
        reference: yield* signalPriceMicros(values.reference, 'signal reference'),
        high: yield* signalPriceMicros(values.high, 'signal high'),
        low: yield* signalPriceMicros(values.low, 'signal low'),
      },
      close: yield* signalPriceMicros(last.close, 'signal close'),
      state: {
        symbol,
        bars1m,
        priceWindow: {
          contextStartAt: chartStartAt,
          contextEndAt: manifest.rangeEndAt,
          referenceAt: first.eventAt,
          observedBarCount: windowBars.length,
          expectedBarCount: (rangeEndMs - chartWindowStartMs) / 60_000,
          missingMinuteAt: missingMinuteBars(windowBars, chartStartAt, manifest.rangeEndAt),
          referencePrice: values.reference,
          rangeHigh: values.high,
          rangeLow: values.low,
          totalVolume: values.volume,
        },
        ...signalWindowStatistics(bars1m),
        technicalIndicators: technicalValues,
        technicalAvailability: recordedTechnicalValues === undefined ? 'UNAVAILABLE' : 'RECORDED',
      },
    }
  })

export const jevSignalFor = (snapshot: StrategyMarketSnapshot, symbol: string) =>
  indexedSignalFor(snapshot, symbol, signalIndexFor(snapshot))

const indexedSignalFor = (
  snapshot: StrategyMarketSnapshot,
  symbol: string,
  index: SnapshotSignalIndex,
  observedXenon = false,
) =>
  Result.gen(function* () {
    const manifest = snapshot.manifest
    if (index.exclusionsBySymbol.has(symbol))
      return yield* unavailable('Jev signal subject is excluded or outside the verified snapshot')
    const base = yield* jevBarSignalFor(snapshot, symbol, index, observedXenon)
    const quote = snapshot.latestQuotes[symbol]
    const trade = indexedLatestTrades(snapshot, index).get(symbol)
    if (quote === undefined || (trade === undefined && !usesOptionalTradeEvidence(manifest, symbol)))
      return yield* unavailable('Jev signals require the verified rolling window, quote and trade')
    const quoteAgeMs = pricingAgeMs(snapshot, quote.eventAt)
    const tradeAgeMs = trade === undefined ? null : pricingAgeMs(snapshot, trade.eventAt)
    const pricingAges = usesWindowTradeEvidence(manifest, symbol) ? [quoteAgeMs] : [quoteAgeMs, tradeAgeMs]
    if (
      (tradeAgeMs !== null && tradeAgeMs < 0) ||
      pricingAges.some((age) => age === null || age < 0 || age > manifest.maximumQuoteAgeMs)
    )
      return yield* unavailable('Jev signal pricing evidence is stale or future dated')
    return {
      prices: {
        ...base.prices,
        bid: yield* priceNumberToMicros(quote.bidPrice, 'bid', 'DOWN'),
        ask: yield* priceNumberToMicros(quote.askPrice, 'ask', 'UP'),
        trade: trade === undefined ? null : yield* signalPriceMicros(trade.price, 'signal trade'),
      },
      state: {
        ...base.state,
        quote: {
          bid: quote.bidPrice,
          ask: quote.askPrice,
          bidSize: quote.bidSize,
          askSize: quote.askSize,
          ageMs: quoteAgeMs,
        },
        latestTrade: trade === undefined ? null : { price: trade.price, size: trade.size, ageMs: tradeAgeMs },
      },
    }
  })

export const jevBenchmarkSignalFor = (snapshot: StrategyMarketSnapshot, symbol: string) =>
  Result.gen(function* () {
    if (snapshot.manifest.benchmarkEvidencePolicy === IntradayBenchmarkEvidencePolicy.CompletedBars) {
      const base = yield* jevBarSignalFor(snapshot, symbol)
      return {
        prices: { reference: base.prices.reference, bid: base.close, ask: base.close },
        state: {
          ...base.state,
          pricingBasis: 'COMPLETED_BAR_CLOSE' as const,
          latestCompletedClose: Number(base.close) / 1_000_000,
        },
      }
    }
    return yield* jevSignalFor(snapshot, symbol)
  })

export const commonMomentumPrices = (
  snapshot: StrategyMarketSnapshot,
  symbol: string,
  benchmarkSymbol: string,
  candidate: Result.Result.Success<ReturnType<typeof jevSignalFor>>,
  benchmark: Result.Result.Success<ReturnType<typeof jevBenchmarkSignalFor>>,
) =>
  Result.gen(function* () {
    const index = signalIndexFor(snapshot)
    const barsBySymbol = indexedBarsBySymbol(snapshot, index)
    const candidateSeries = barsBySymbol.get(symbol)
    const benchmarkSeries = barsBySymbol.get(benchmarkSymbol)
    let reference: SnapshotBar | undefined
    let benchmarkReference: SnapshotBar | undefined
    if (candidateSeries !== undefined && benchmarkSeries !== undefined) {
      for (const bar of candidateSeries.bars) {
        const matched = benchmarkSeries.byEventAt.get(bar.eventAt)
        if (matched !== undefined) {
          reference = bar
          benchmarkReference = matched
          break
        }
      }
    }
    if (reference === undefined || benchmarkReference === undefined)
      return yield* unavailable('Relative momentum requires a common actual observed minute')
    const completedBars = snapshot.manifest.benchmarkEvidencePolicy === IntradayBenchmarkEvidencePolicy.CompletedBars
    const candidatePrices = {
      ...candidate.prices,
      reference: yield* signalPriceMicros(reference.open, 'signal reference'),
    }
    const benchmarkPrices = {
      ...benchmark.prices,
      reference: yield* signalPriceMicros(benchmarkReference.open, 'signal reference'),
    }
    if (!completedBars)
      return {
        referenceAt: reference.eventAt,
        comparisonAt: snapshot.manifest.observedAt,
        pricingBasis: 'CURRENT_QUOTES' as const,
        candidate: candidatePrices,
        benchmark: benchmarkPrices,
      }
    const latestMinute = index.rangeEndMs - 60_000
    const candidateClose = candidateSeries?.byEventMs.get(latestMinute)
    const benchmarkClose = benchmarkSeries?.byEventMs.get(latestMinute)
    if (candidateClose === undefined || benchmarkClose === undefined)
      return yield* unavailable('Relative momentum requires the same completed ending minute')
    const candidateClosingPrice = yield* signalPriceMicros(candidateClose.close, 'relative candidate close')
    const benchmarkClosingPrice = yield* signalPriceMicros(benchmarkClose.close, 'relative benchmark close')
    return {
      referenceAt: reference.eventAt,
      comparisonAt: snapshot.manifest.rangeEndAt,
      pricingBasis: 'COMPLETED_BAR_CLOSE' as const,
      candidate: {
        ...candidatePrices,
        bid: candidateClosingPrice,
        ask: candidateClosingPrice,
        trade: candidateClosingPrice,
      },
      benchmark: {
        ...benchmarkPrices,
        bid: benchmarkClosingPrice,
        ask: benchmarkClosingPrice,
      },
    }
  })

interface TradingSignalSource {
  readonly protocol: JevProtocolMaterial
  readonly equityShortEligibility?: Readonly<Record<string, EquityShortEligibility>> | undefined
  readonly portfolio: JevPortfolio
}

// Shared deterministic material preserves v38 reconstruction; each caller applies its own strict version decoder.
export const jevTradingSignalRequestMaterial = (
  snapshot: StrategyMarketSnapshot,
  symbol: string,
  native: TradingSignalSource,
  selectionPolicy: EntryAblationSelection | null,
) => indexedRequestMaterial(snapshot, symbol, native, selectionPolicy, signalIndexFor(snapshot), false)

const indexedRequestMaterial = (
  snapshot: StrategyMarketSnapshot,
  symbol: string,
  native: TradingSignalSource,
  selectionPolicy: EntryAblationSelection | null,
  index: SnapshotSignalIndex,
  observedXenon: boolean,
) =>
  Result.gen(function* () {
    if (native.portfolio.purpose !== JevPurpose.Entry)
      return yield* unavailable(
        'Model inference is restricted to flat entry observations; held positions use their bound exit policy',
      )
    const candidate = yield* indexedSignalFor(snapshot, symbol, index, observedXenon)
    const { calendar, sessionDate } = snapshot.manifest
    const continuous = isContinuousMarket(calendar)
    // Legacy request hashes include the wider IEX capture envelope.
    const session = continuous
      ? undefined
      : (observedXenon ? regularEquitySessions(calendar) : calendar.sessions).find(({ date }) => date === sessionDate)
    if (!continuous && session === undefined)
      return yield* unavailable('Jev signal snapshot has no matching market session')
    const observed = index.observedMs
    const cryptoFeeTier =
      instrumentMarket(symbol) === MarketKind.Crypto
        ? effectiveCryptoFeeTier(
            native.portfolio.brokerState.account.cryptoFeeTier,
            native.portfolio.brokerState.account.observedAt,
            snapshot.manifest.observedAt,
          )
        : null
    const economics = yield* jevEntryEconomics({
      feeAt: snapshot.manifest.observedAt,
      cryptoFeeTier,
      protocol: native.protocol,
      symbol,
      bidMicros: candidate.prices.bid,
      askMicros: candidate.prices.ask,
      capitalMicros: native.portfolio.brokerState.account.equityMicros,
    })
    const isV62 = isDormantV62XenonProtocol(native.protocol)
    const cooldownSides =
      hasPostStopCooldownProtocol(native.protocol) || isV62
        ? symbolPostStopCooldownSides(
            native.portfolio.sessionStoppedSides,
            symbol,
            postStopCooldownWindowForProtocol(native.protocol, snapshot.manifest.observedAt),
          )
        : []
    const shortEligible =
      (hasEquityShortProtocol(native.protocol) || isV62) &&
      !cooldownSides.includes('SHORT') &&
      equityClockSession(
        snapshot.manifest.observedAt,
        regularEquitySessionCloseAt(snapshot.manifest.calendar, snapshot.manifest.sessionDate),
      ) === 'regular' &&
      equityShortIsEligible(
        native.equityShortEligibility?.[symbol],
        native.portfolio.brokerState.account.accountId,
        symbol,
        snapshot.manifest.observedAt,
      )
    const composite = hasCompositeEntryProtocol(native.protocol) || isV62
    const displayedBidQuantityAtoms =
      composite || ((hasShortBidDepthGateProtocol(native.protocol) || isV62) && shortEligible)
        ? (yield* quantityFromNumber(candidate.state.quote.bidSize).pipe(
            Result.mapError(
              (cause) => new JevContractError({ message: 'Short displayed bid quantity is invalid', cause }),
            ),
          )).toString()
        : undefined
    const latestQuote = snapshot.latestQuotes[symbol]
    const latestTrade = indexedLatestTrades(snapshot, index).get(symbol)
    const tradeAnchoredPolicy = tradeAnchoredEntryPolicyForProtocol(native.protocol)
    const usesVolume = isTradeAnchoredEntryPolicyV2(tradeAnchoredPolicy)
    const latestBarForVolume = usesVolume
      ? indexedBarsBySymbol(snapshot, index)
          .get(symbol)
          ?.byEventMs.get(index.rangeEndMs - 60_000)
      : undefined
    const trailing5sTradeBucket =
      usesVolume && latestQuote !== undefined && latestTrade !== undefined
        ? yield* trailing5sTradeBucketForSymbol(snapshot, symbol, {
            maximumAgeMs: tradeAnchoredPolicy.maximumTradeAgeMs,
          })
        : undefined
    const tradeAnchoredContext =
      (usesTimedAlphaFilter(native.protocol) || usesXenonExecutionParityV2(native.protocol) || isV62) &&
      instrumentMarket(symbol) === MarketKind.Equity &&
      latestQuote !== undefined &&
      latestTrade !== undefined &&
      (yield* jevEntryQuoteExclusion(latestQuote)) === JevEntryExclusion.Spread
        ? {
            feed: snapshot.manifest.feed,
            observedAt: snapshot.manifest.observedAt,
            quote: {
              bidPriceMicros: candidate.prices.bid.toString(),
              askPriceMicros: candidate.prices.ask.toString(),
              eventAt: latestQuote.eventAt,
              ...(latestQuote.ingestedAt === undefined ? {} : { ingestedAt: latestQuote.ingestedAt }),
            },
            freshTrade: {
              priceMicros: (yield* priceNumberToMicros(latestTrade.price, 'trade', 'NEAREST')).toString(),
              eventAt: latestTrade.eventAt,
              ...(latestTrade.ingestedAt === undefined ? {} : { ingestedAt: latestTrade.ingestedAt }),
            },
            ...(latestBarForVolume !== undefined
              ? { prior1mVolumeShares: prior1mBarVolumeWholeShares(latestBarForVolume.volume) }
              : {}),
            ...(trailing5sTradeBucket === undefined ? {} : { trailing5sTradeBucket }),
          }
        : undefined
    const webullContext = yield* indexedWebullEntryContext(snapshot, index, symbol)
    const macro = composite ? yield* indexedEquityMacroContext(snapshot, index, observedXenon) : undefined
    return {
      ...(selectionPolicy === null
        ? { schemaVersion: 'bayn.entry-inference-input.v8' }
        : { schemaVersion: 'bayn.entry-ablation-input.v1', selectionPolicy }),
      protocol: native.protocol,
      chartSource: {
        symbol,
        windowEndAt: snapshot.manifest.rangeEndAt,
        bars: candidate.state.bars1m.map(({ minuteBeforeWindowEnd, open, high, low, close, volume }) => ({
          minuteBeforeWindowEnd,
          open,
          high,
          low,
          close,
          volume,
        })),
      },
      funding: {
        bidMicros: candidate.prices.bid.toString(),
        askMicros: candidate.prices.ask.toString(),
        capitalMicros: native.portfolio.brokerState.account.equityMicros,
        cryptoFeeTier,
        ...(shortEligible
          ? {
              accountId: native.portfolio.brokerState.account.accountId,
              equityShortEligibility: native.equityShortEligibility?.[symbol],
            }
          : {}),
        ...(displayedBidQuantityAtoms === undefined ? {} : { displayedBidQuantityAtoms }),
        ...(cooldownSides.length > 0 ? { postStopCooldownSides: cooldownSides } : {}),
        ...(tradeAnchoredContext === undefined ? {} : { tradeAnchoredContext }),
      },
      numericalState: {
        schemaVersion: native.protocol.inputDefinition,
        ...(macro === undefined ? {} : { macro }),
        webullContext,
        task: {
          positionPolicy: native.protocol.positionPolicy,
          horizonMinutes: native.protocol.horizonMinutes,
          decisionPurpose: native.portfolio.purpose,
          purpose:
            'Evaluate the supplied trading signals. No unreported outside facts or future observations are available.',
        },
        entryEconomics: economics,
        execution: {
          orderType: 'LIMIT',
          timeInForce: continuous ? 'IOC' : 'DAY',
          extendedHours: !continuous,
          sizingPolicy: native.protocol.entrySizingPolicy,
          maximumEntrySpreadBps: jevMarketForSymbol(symbol).maximumEntrySpreadBps,
          maximumEntryFeeBps: economics?.entryTakerFeeBps ?? jevMarketForSymbol(symbol).estimatedTakerFeeBps,
          maximumExitFeeBps: jevMarketForSymbol(symbol).estimatedTakerFeeBps,
          estimatedRoundTripFeesBps:
            (economics?.entryTakerFeeBps ?? jevMarketForSymbol(symbol).estimatedTakerFeeBps) +
            jevMarketForSymbol(symbol).estimatedTakerFeeBps,
        },
        units: {
          prices: 'USD per unit',
          volume: continuous ? 'base asset units on Alpaca crypto US' : 'shares on the IEX feed',
          quoteSize: 'raw provider size units; not consolidated liquidity',
          ...(usesOptionalTradeEvidence(snapshot.manifest, symbol)
            ? {
                latestTrade:
                  'last actual trade since lookback start; null when no actual trade was observed; ageMs is contextual, not an executable price',
              }
            : usesWindowTradeEvidence(snapshot.manifest, symbol)
              ? { latestTrade: 'last actual trade since lookback start; ageMs is contextual, not an executable price' }
              : {}),
          returns: 'basis points, 100 bps = 1 percent',
          technicalPrices: 'USD per unit',
          rsi14: 'RSI percentage points',
          realizedVolatility60ReturnsRatio: 'unannualized return ratio',
          rangeLocationPpm: '0 at rolling range low, 1000000 at rolling range high; bounded to this range',
        },
        session: {
          observedAt: snapshot.manifest.observedAt,
          completedBarWindowEndsAt: snapshot.manifest.rangeEndAt,
          completedBarWindowAgeMs: observed - index.rangeEndMs,
          schedule: continuous ? 'CONTINUOUS' : 'SESSIONS',
          minutesSinceOpen: session === undefined ? null : (observed - Date.parse(session.openAt)) / 60_000,
          minutesUntilClose: session === undefined ? null : (Date.parse(session.closeAt) - observed) / 60_000,
          barIntervalMinutes: 1,
          feed: snapshot.manifest.feed,
          coverage: continuous ? 'Alpaca crypto US venue' : 'exchange-only; not the consolidated market',
        },
        candidate: candidate.state,
      },
    }
  })

const requestFromSnapshot = (
  snapshot: StrategyMarketSnapshot,
  symbol: string,
  native: {
    readonly protocol: JevProtocol
    readonly portfolio: JevPortfolio
    readonly equityShortEligibility?: Readonly<Record<string, EquityShortEligibility>>
  },
  selectionPolicy: EntryAblationSelection | null,
) =>
  jevTradingSignalRequestMaterial(snapshot, symbol, native, selectionPolicy).pipe(
    Result.flatMap(prepareEntryInferenceInput),
  )

type SignalIndex = ReturnType<typeof signalIndexFor>

type XenonLiveSignalObservation = {
  readonly protocol: JevProtocolMaterial
  readonly snapshot: StrategyMarketSnapshot
  readonly portfolio?: JevPortfolio | undefined
  readonly equityShortEligibility?: Readonly<Record<string, EquityShortEligibility>> | undefined
  readonly xenonHistory?: XenonHistory | undefined
  readonly xenonFilledSymbols?: readonly string[] | undefined
  readonly xenonFilledWaterfillQuantities?: Readonly<Record<string, string>> | undefined
}

const hasOpeningHistoryForSymbol = (
  observation: XenonLiveSignalObservation,
  symbol: string,
  originatingMinute: number,
  signalMinute: number,
  index: SignalIndex,
): boolean => {
  if (!usesXenonVetoes(observation.protocol) || originatingMinute !== 1) return true
  const prior = observation.xenonHistory?.at(-1)?.symbols[symbol]
  const bars = prior?.closingBars
  if (prior === undefined || bars === undefined || bars.at(-1)?.[4] !== prior.close) return false
  const { snapshot } = observation
  const start = Date.parse(snapshot.manifest.rangeStartAt)
  const openingBars = new Map<number, (typeof snapshot.bars)[number]>()
  for (const bar of indexedBarsBySymbol(snapshot, index).get(symbol)?.bars ?? []) {
    if (!bar.final) continue
    const minuteIndex = (Date.parse(bar.eventAt) - start) / 60_000
    if (Number.isInteger(minuteIndex) && minuteIndex >= 0 && minuteIndex <= signalMinute) {
      openingBars.set(minuteIndex, bar)
    }
  }
  const opening = openingBars.get(0)
  return (
    opening !== undefined &&
    openingBars.size === signalMinute + 1 &&
    Math.abs(opening.open - prior.close) < prior.close * maximumUnverifiedGap
  )
}

export const usesObservedP2 = (observation: XenonLiveSignalObservation, options?: JevTradingSignalOptions) => {
  if (
    (!isPaperXenonV60OrNewerProtocol(observation.protocol) && !isDormantV62XenonProtocol(observation.protocol)) ||
    options?.featureFlags?.xenonObservedRanking !== true
  )
    return false
  const window = xenonDecisionWindow(observation.snapshot.manifest, observation.protocol, 2)
  return (
    Result.isSuccess(window) &&
    window.success.originatingMinute !== null &&
    isRollingXenonMinute(window.success.originatingMinute, window.success.totalMinutes)
  )
}

const isValidObservedW1bTradedBar = (bar: SnapshotBar): boolean => {
  if (
    !Number.isFinite(bar.open) ||
    bar.open <= 0 ||
    !Number.isFinite(bar.close) ||
    bar.close <= 0 ||
    !Number.isFinite(bar.volume) ||
    bar.volume <= 0 ||
    !Number.isFinite(bar.low) ||
    bar.low <= 0 ||
    bar.low > Math.min(bar.open, bar.close) ||
    !Number.isFinite(bar.high) ||
    bar.high <= 0 ||
    bar.high < Math.max(bar.open, bar.close) ||
    bar.high < bar.low
  ) {
    return false
  }
  if (bar.vwap !== null && (!Number.isFinite(bar.vwap) || bar.vwap <= 0 || bar.vwap < bar.low || bar.vwap > bar.high)) {
    return false
  }
  return true
}

const hasObservedW1bCurrentBars = (
  snapshot: StrategyMarketSnapshot,
  index: SignalIndex,
  symbol: string,
  openNanos: bigint,
  originatingMinute: number,
  signalMinute: number,
): boolean => {
  const required = originatingMinute === signalMinute ? [originatingMinute] : [originatingMinute, signalMinute]
  const found = new Map<number, SnapshotBar>()
  for (const bar of indexedBarsBySymbol(snapshot, index).get(symbol)?.bars ?? []) {
    if (!bar.final) continue
    const eventNanos = observedIexTime(bar, symbol, index)
    if (eventNanos === null) continue
    const delta = eventNanos - openNanos
    if (delta < 0n || delta % 60_000_000_000n !== 0n) continue
    const m = Number(delta / 60_000_000_000n)
    if (!required.includes(m)) continue
    if (found.has(m)) return false
    found.set(m, bar)
  }
  return required.every((m) => {
    const bar = found.get(m)
    return bar !== undefined && isValidObservedW1bTradedBar(bar)
  })
}

const pricedP2Sides = (
  observation: XenonLiveSignalObservation,
  index: SignalIndex,
  symbol: string,
  minute: number,
  originatingMinute: number,
) =>
  Result.gen(function* () {
    const { protocol, snapshot } = observation
    const bars = indexedBarsBySymbol(snapshot, index).get(symbol)?.byEventMs
    const origin = bars?.get(index.rangeStartMs + originatingMinute * 60_000)
    const lastBar = bars?.get(index.rangeEndMs - 60_000)
    const sides = new Map<XenonOrderSide, PricedXenonEntry>()
    if (
      origin?.final !== true ||
      lastBar?.final !== true ||
      !Number.isFinite(origin.close) ||
      origin.close <= 0 ||
      !Number.isFinite(lastBar.close) ||
      lastBar.close <= 0
    )
      return sides
    const shortLiquidityGatePolicy = shortLiquidityGatePolicyForProtocol(protocol)
    const tradeAnchoredEntryPolicy = tradeAnchoredEntryPolicyForProtocol(protocol)
    if (!isTradeAnchoredEntryPolicyV2(tradeAnchoredEntryPolicy)) return sides
    const stopBps =
      portfolioRiskClusterForSymbol(symbol) === 'BROAD_INDEX'
        ? defaultXenonIntradayCorePolicy.etfStopBps
        : defaultXenonIntradayCorePolicy.p2StopBps
    for (const side of ['LONG', 'SHORT'] as const) {
      const price = yield* priceXenonEntry({
        symbol,
        side,
        protocol,
        snapshot,
        lastBar,
        minute,
        originatingMinute,
        stopBps,
        originatingBarCloseMicros: usdToMicros(origin.close),
        options: {
          tradeAnchoredEntryPolicy,
          ...(shortLiquidityGatePolicy === undefined ? {} : { shortLiquidityGatePolicy }),
        },
      }).pipe(
        Result.mapError(
          (cause) => new JevContractError({ message: `Cannot price observed P2 candidate ${symbol}`, cause }),
        ),
      )
      if (price !== null) sides.set(side, price)
    }
    return sides
  })

export const resolveXenonV59LiveSignalOptions = (
  observation: XenonLiveSignalObservation,
  index: SignalIndex = signalIndexFor(observation.snapshot),
  options?: JevTradingSignalOptions,
  stage: 'preflight' | 'verified' = 'verified',
): Result.Result<XenonSignalOptions, JevContractError> =>
  Result.gen(function* () {
    const { snapshot, protocol, portfolio } = observation
    if (portfolio === undefined) return { graceMinutes: 2 }
    const { manifest } = snapshot
    const calendar = manifest.calendar
    if (isContinuousMarket(calendar)) return { graceMinutes: 2 }
    const regularSession = regularEquitySessions(calendar).find((entry) => entry.date === manifest.sessionDate)
    if (regularSession === undefined) return { graceMinutes: 2 }
    const openMs = Date.parse(regularSession.openAt)
    const totalMinutes = (Date.parse(regularSession.closeAt) - openMs) / 60_000
    const signalMinute = (Date.parse(manifest.rangeEndAt) - openMs) / 60_000 - 1
    const reentryGateActive = isXenonSessionReentryGateProtocol(protocol)
    const accountId = portfolio.brokerState.account.accountId
    const history = reentryGateActive
      ? yield* resolveCausalSessionReentry({
          ...pickSessionReentrySourceOptions(options),
          brokerOrders: portfolio.brokerState.orders,
          sessionDate: manifest.sessionDate,
          accountId,
          cutoffAt: manifest.observedAt,
          cutoffMinute: signalMinute,
          feeModel: protocol.executionModel,
        }).pipe(
          Result.mapError(
            (cause) =>
              new JevContractError({
                message: `Session reentry round-trip resolution failed: ${cause.message}`,
                cause,
              }),
          ),
        )
      : undefined
    const originatingMinute = originatingXenonDecisionMinute(signalMinute, 2, protocol, totalMinutes)
    if (originatingMinute === null) {
      return {
        graceMinutes: 2 as const,
        ...history,
        ...(options?.featureFlags === undefined ? {} : { featureFlags: options.featureFlags }),
      }
    }

    const filledSymbols = observation.xenonFilledSymbols ?? []
    const filledSet = new Set(filledSymbols)
    const pinnedMega = filledSymbols.find((symbol) => portfolioRiskClusterForSymbol(symbol) === 'MEGACAP_TECH')
    const heldSymbols =
      portfolio.purpose === JevPurpose.Entry && portfolio.concurrentDisjointPositions === true
        ? new Set(
            portfolio.brokerState.positions
              .filter((position) => BigInt(position.quantityAtoms) !== 0n)
              .map((position) => position.symbol),
          )
        : undefined
    const concurrentCapacityReached = heldSymbols !== undefined && heldSymbols.size >= protocol.maximumPositions
    const entryPolicy = tradeAnchoredEntryPolicyForProtocol(protocol)
    const observedP2 = usesObservedP2(observation, options)
    const observedW1b =
      (isPaperXenonV60OrNewerProtocol(protocol) || isDormantV62XenonProtocol(protocol)) &&
      options?.featureFlags?.xenonObservedRanking === true &&
      originatingMinute === 29
    const openNanos = observedW1b ? intradayInstantNanos(regularSession.openAt) : 0n
    const marketEligible = new Map<string, ReadonlyMap<XenonOrderSide, PricedXenonEntry | null>>()
    const structuralSymbols = new Set<string>()

    for (const symbol of manifest.candidateSymbols ?? protocol.candidateSymbols) {
      if (filledSet.has(symbol)) continue
      if (concurrentCapacityReached || heldSymbols?.has(symbol) === true) continue
      const hasOpeningHistory = hasOpeningHistoryForSymbol(observation, symbol, originatingMinute, signalMinute, index)
      if (hasOpeningHistory) structuralSymbols.add(symbol)
      if (index.exclusionsBySymbol.has(symbol) || snapshot.latestQuotes[symbol] === undefined) continue
      const entryExclusion = yield* jevTradeAnchoredQuoteExclusion({ snapshot, symbol, policy: entryPolicy }).pipe(
        Result.mapError((cause) =>
          cause instanceof JevContractError
            ? cause
            : new JevContractError({ message: `Cannot evaluate Xenon quote eligibility for ${symbol}`, cause }),
        ),
      )
      if (
        entryExclusion !== null ||
        !hasOpeningHistory ||
        (observedW1b && !hasObservedW1bCurrentBars(snapshot, index, symbol, openNanos, originatingMinute, signalMinute))
      )
        continue
      const sides: ReadonlyMap<XenonOrderSide, PricedXenonEntry | null> = observedP2
        ? yield* pricedP2Sides(observation, index, symbol, signalMinute, originatingMinute)
        : new Map([
            ['LONG', null],
            ['SHORT', null],
          ])
      if (sides.size > 0) marketEligible.set(symbol, sides)
    }

    const isV60 = isJevProtocolV60OrNewer(protocol)
    const cooldownWindow =
      isV60 && hasPostStopCooldownProtocol(protocol) && portfolio.purpose === JevPurpose.Entry
        ? postStopCooldownWindowForProtocol(protocol, manifest.observedAt)
        : undefined
    const sessionStoppedSides = portfolio.purpose === JevPurpose.Entry ? portfolio.sessionStoppedSides : undefined
    const regularCloseAt = regularEquitySessionCloseAt(manifest.calendar, manifest.sessionDate)
    const isRegularSession = equityClockSession(manifest.observedAt, regularCloseAt) === 'regular'
    const shortEligibility = observation.equityShortEligibility
    const accountShortBlocked =
      shortEligibility !== undefined &&
      Object.values(shortEligibility).some(
        (entry) => !entry.accountActive || entry.shortingEnabled !== true || entry.noShorting !== false,
      )

    const isSymbolSidePolicyEligible = (symbol: string, side: XenonOrderSide, requireLoadedShort: boolean): boolean => {
      if (isV60) {
        if (
          cooldownWindow !== undefined &&
          isSideInPostStopCooldown(sessionStoppedSides, symbol, side, cooldownWindow)
        ) {
          return false
        }
        if (
          history !== undefined &&
          !evaluateResolvedSessionReentryGate({
            history,
            symbol,
            side,
            evaluatedAt: manifest.observedAt,
            evaluatedMinute: signalMinute,
            policy: defaultSessionReentryPolicy,
          }).admitted
        ) {
          return false
        }
      }
      if (side === 'SHORT') {
        if (!isRegularSession) return false
        if (requireLoadedShort) {
          if (
            (shortEligibility !== undefined || (isV60 && stage === 'verified')) &&
            !equityShortIsEligible(shortEligibility?.[symbol], accountId, symbol, manifest.observedAt)
          ) {
            return false
          }
        } else if (
          accountShortBlocked ||
          (shortEligibility !== undefined &&
            Object.hasOwn(shortEligibility, symbol) &&
            !equityShortIsEligible(shortEligibility[symbol], accountId, symbol, manifest.observedAt))
        ) {
          return false
        }
      }
      return true
    }
    const isSymbolSideEligible = (symbol: string, side: XenonOrderSide): boolean =>
      marketEligible.get(symbol)?.has(side) === true && isSymbolSidePolicyEligible(symbol, side, true)

    const observedP2OrderEligibility = (() => {
      if (!observedP2) return undefined
      const fundingObservation = {
        protocol,
        snapshot,
        portfolio,
        ...(observation.xenonFilledWaterfillQuantities === undefined
          ? {}
          : { xenonFilledWaterfillQuantities: observation.xenonFilledWaterfillQuantities }),
        ...(observation.equityShortEligibility === undefined
          ? {}
          : { equityShortEligibility: observation.equityShortEligibility }),
      }
      const capacity = entryCapacity(
        fundingObservation,
        options?.featureFlags === undefined ? undefined : { featureFlags: options.featureFlags },
      )
      if (capacity === null) return () => Result.succeed(false)
      return (
        order: Parameters<NonNullable<XenonSignalOptions['eligibleObservedP2Order']>>[0],
        pinnedOrders?: readonly Parameters<NonNullable<XenonSignalOptions['eligibleObservedP2Order']>>[0][],
      ) => {
        const priced = marketEligible.get(order.symbol)?.get(order.side)
        if (priced === null || priced === undefined) return Result.succeed(false)
        return canFundV60ObservedOrder({
          observation: fundingObservation,
          order,
          priced,
          capacity,
          ...(pinnedOrders === undefined ? {} : { pinnedOrders }),
          stage,
          ...(options?.featureFlags === undefined ? {} : { featureFlags: options.featureFlags }),
        })
      }
    })()

    const classifySymbolSideIneligible = (
      symbol: string,
      side: XenonOrderSide,
    ): { readonly category: ObservedP2ExclusionCategory; readonly detail: string } | undefined => {
      if (filledSet.has(symbol)) return undefined
      if (concurrentCapacityReached) {
        return { category: 'OCCUPIED_SYMBOL', detail: 'Concurrent position capacity is already filled' }
      }
      if (heldSymbols?.has(symbol) === true) {
        return { category: 'OCCUPIED_SYMBOL', detail: 'Symbol is already held in an open concurrent position' }
      }
      if (index.exclusionsBySymbol.has(symbol)) {
        return { category: 'EXECUTION_CONSTRAINT', detail: 'Symbol excluded by snapshot candidate exclusions' }
      }
      if (snapshot.latestQuotes[symbol] === undefined) {
        return { category: 'MISSING_DATA', detail: 'Missing latest quote at cutoff' }
      }
      if (marketEligible.get(symbol)?.has(side) !== true) {
        return {
          category: structuralSymbols.has(symbol) ? 'EXECUTION_CONSTRAINT' : 'MISSING_DATA',
          detail: structuralSymbols.has(symbol)
            ? 'Quote or observed bar eligibility rejected this candidate'
            : 'Missing required opening history',
        }
      }
      if (isV60) {
        if (
          cooldownWindow !== undefined &&
          isSideInPostStopCooldown(sessionStoppedSides, symbol, side, cooldownWindow)
        ) {
          return { category: 'EXECUTION_CONSTRAINT', detail: `Post-stop cooldown active for ${side}` }
        }
        if (
          history !== undefined &&
          !evaluateResolvedSessionReentryGate({
            history,
            symbol,
            side,
            evaluatedAt: manifest.observedAt,
            evaluatedMinute: signalMinute,
            policy: defaultSessionReentryPolicy,
          }).admitted
        ) {
          return { category: 'EXECUTION_CONSTRAINT', detail: `Session reentry gate blocked ${side}` }
        }
      }
      if (side === 'SHORT') {
        if (!isRegularSession) {
          return { category: 'EXECUTION_CONSTRAINT', detail: 'Short entry unavailable outside regular session' }
        }
        if (
          (shortEligibility !== undefined || (isV60 && stage === 'verified')) &&
          !equityShortIsEligible(shortEligibility?.[symbol], accountId, symbol, manifest.observedAt)
        ) {
          return { category: 'EXECUTION_CONSTRAINT', detail: 'Short borrow eligibility unavailable' }
        }
      }
      return undefined
    }

    return {
      graceMinutes: 2 as const,
      ...history,
      ...(options?.featureFlags === undefined ? {} : { featureFlags: options.featureFlags }),
      ...((isPaperXenonV60OrNewerProtocol(protocol) || isDormantV62XenonProtocol(protocol)) &&
      options?.featureFlags?.xenonObservedRanking === true
        ? {
            peerIndexFor: (signalLookbackStartMinute: number) =>
              indexedXenonPeers(snapshot, { signalLookbackStartMinute, signalMinute }, index),
          }
        : {}),
      eligibleCandidate: (symbol, side) =>
        filledSet.has(symbol)
          ? true
          : side === undefined
            ? !observedP2 && marketEligible.has(symbol)
            : isSymbolSideEligible(symbol, side),
      classifyIneligible: classifySymbolSideIneligible,
      eligibleF1Hedge: (order) =>
        pinnedMega !== undefined ? order.symbol === pinnedMega : isSymbolSideEligible(order.symbol, order.side),
      ...(observedP2OrderEligibility === undefined ? {} : { eligibleObservedP2Order: observedP2OrderEligibility }),
      structuralEligibleCandidate: (symbol, side) =>
        filledSet.has(symbol)
          ? true
          : structuralSymbols.has(symbol) && (side === undefined || isSymbolSidePolicyEligible(symbol, side, false)),
    }
  })

const openingHistoryFor = (
  observation: XenonLiveSignalObservation,
  ctx: XenonCandidateFeatureContext,
  index: SignalIndex,
) => {
  if (!usesXenonVetoes(observation.protocol) || ctx.originatingMinute !== 1) return undefined
  const { symbol } = ctx.order
  const prior = observation.xenonHistory?.at(-1)?.symbols[symbol]
  const bars = prior?.closingBars
  if (prior === undefined || bars === undefined || bars.at(-1)?.[4] !== prior.close) return null
  if (!hasOpeningHistoryForSymbol(observation, symbol, ctx.originatingMinute, ctx.signalMinute, index)) return null
  return bars
}

type XenonEntryMaterialObservation = {
  readonly protocol: JevProtocolMaterial
  readonly snapshot: StrategyMarketSnapshot
  readonly portfolio: JevPortfolio
  readonly observedAt: string
  readonly authorityGenerationHash: string
  readonly contentHash: string
  readonly equityShortEligibility?: Readonly<Record<string, EquityShortEligibility>> | undefined
  readonly xenonHistory?: XenonHistory | undefined
  readonly hftOfiBuckets?: Result.Result.Success<ReturnType<typeof reproduceJevCandidateObservation>>['hftOfiBuckets']
}

const buildXenonSetupBindingContext = (
  observation: XenonEntryMaterialObservation,
  ctx: XenonCandidateFeatureContext,
  options?: {
    readonly companionContexts?: readonly XenonCandidateFeatureContext[]
    readonly featureFlags?: BaynFeatureFlags
    readonly expiresAt?: string
  },
): Result.Result<SetupBindingBuildContext | undefined, JevContractError> =>
  Result.gen(function* () {
    if (!usesSetupPolicyBinding(observation.protocol) && !isDormantV62XenonProtocol(observation.protocol)) {
      return undefined
    }
    return {
      protocolHash: yield* canonicalHashV1Result(observation.protocol).pipe(
        Result.mapError((cause) => new JevContractError({ message: 'Jev source protocol cannot be hashed', cause })),
      ),
      expiresAt:
        options?.expiresAt ??
        utcInstantFromEpochMillis(Date.parse(observation.observedAt) + observation.protocol.inferenceValidityMs),
      companionSetHash: yield* hashXenonCompanionSet(
        (options?.companionContexts ?? [ctx]).map((entry) => ({
          symbol: entry.order.symbol,
          side: entry.order.side,
          tag: entry.order.tag,
          originatingMinute: entry.originatingMinute,
        })),
      ),
      recordedFlagsHash: hashRecordedEntryFlags(
        hasEnabledBaynFeatureFlag(options?.featureFlags)
          ? formatRecordedEntryFeatureFlags(options.featureFlags)
          : undefined,
      ),
    }
  })

/**
 * Constructs and validates a Xenon single-stage `EntryInferenceMaterial` from a verified or
 * dormant-v62 observation, including causal Webull Nasdaq Basic MQTT evidence when present.
 * Leaves `prepareEntryInferenceInput` (and live admission) strictly bound to `JevProtocolSchema`.
 */
export const xenonV59RequestMaterialFromObservation = (
  observation: XenonEntryMaterialObservation,
  ctx: XenonCandidateFeatureContext,
  options?: {
    readonly companionContexts?: readonly XenonCandidateFeatureContext[]
    readonly featureFlags?: BaynFeatureFlags
    readonly expiresAt?: string
  },
) =>
  Result.gen(function* () {
    const index = signalIndexFor(observation.snapshot)
    const setupBindingContext = yield* buildXenonSetupBindingContext(observation, ctx, options)
    const material = yield* buildIndexedXenonEntryMaterial(
      observation,
      ctx,
      index,
      undefined,
      'active',
      setupBindingContext,
    )
    const verified = yield* verifyEntryInferenceSource(
      material,
      setupBindingContext?.policy === undefined ? undefined : { servingPolicy: setupBindingContext.policy },
    )
    return { input: material, ...verified }
  })

export const xenonV59RequestFromObservation = (
  observation: Result.Result.Success<ReturnType<typeof reproduceJevCandidateObservation>>,
  ctx: XenonCandidateFeatureContext,
  options?: {
    readonly companionContexts?: readonly XenonCandidateFeatureContext[]
    readonly featureFlags?: BaynFeatureFlags
    readonly expiresAt?: string
  },
) =>
  Result.gen(function* () {
    const index = signalIndexFor(observation.snapshot)
    const setupBindingContext = yield* buildXenonSetupBindingContext(observation, ctx, options)
    return yield* indexedXenonRequest(observation, ctx, index, undefined, 'active', setupBindingContext)
  })

type V60EntrySemanticsMode = 'active' | 'retained_pre_economics'

interface SetupBindingBuildContext {
  readonly protocolHash: string
  readonly expiresAt: string
  readonly companionSetHash: string
  readonly recordedFlagsHash: string
  readonly policy?: CompiledServingPolicy<AnySetupDefinition>
}

const buildIndexedXenonEntryMaterial = (
  observation: XenonEntryMaterialObservation,
  ctx: XenonCandidateFeatureContext,
  index: SignalIndex,
  precomputedOpeningHistory?: ReturnType<typeof openingHistoryFor>,
  v60SemanticsMode: V60EntrySemanticsMode = 'active',
  setupBindingContext?: SetupBindingBuildContext,
) =>
  Result.gen(function* () {
    if (isJevProtocolV62OrNewer(observation.protocol) && !isDormantV62XenonProtocol(observation.protocol)) {
      return yield* unavailable('Xenon v62 entry construction requires trusted bayn.jev.protocol.v62 policy binding')
    }
    const isV62 = isDormantV62XenonProtocol(observation.protocol)
    const { symbol } = ctx.order
    const { snapshot } = observation
    const quote = snapshot.latestQuotes[symbol]
    if (quote === undefined) return yield* unavailable('Xenon v59 requires a current quote for each candidate leg')
    if (ctx.observedRanking === true) {
      const trade = indexedLatestTrades(snapshot, index).get(symbol)
      if (
        observation.observedAt !== snapshot.manifest.observedAt ||
        observedIexTime(quote, symbol, index) === null ||
        (trade !== undefined && observedIexTime(trade, symbol, index) === null)
      )
        return yield* unavailable('Observed Xenon pricing does not belong to this IEX source cut')
    }
    const isV60 = isPaperXenonV60OrNewerProtocol(observation.protocol) || isV62
    const useV60Economics = isV60 && v60SemanticsMode === 'active'
    const entryPolicy = tradeAnchoredEntryPolicyForProtocol(observation.protocol)
    const baselineCap = entryPolicy.baselineFlatSpreadCapBps ?? 5
    const bidMicros = yield* priceNumberToMicros(quote.bidPrice, 'bid', 'DOWN')
    const askMicros = yield* priceNumberToMicros(quote.askPrice, 'ask', 'UP')
    const spreadAdmissionMode: V60SpreadAdmissionMode | undefined = useV60Economics
      ? (askMicros - bidMicros) * 20_000n > BigInt(baselineCap) * (askMicros + bidMicros)
        ? 'TRADE_ANCHORED_ACTIVE_TAPE_BYPASS'
        : 'TIGHT_NATIVE'
      : undefined
    const v60HoldMinutes = isV60 ? ctx.order.maxHoldMinutes : undefined
    const policyBaseHoldMinutes = useV60Economics ? xenonWaveBaseHoldMinutes(ctx.order.tag) : undefined
    const wideRecovered = useV60Economics ? false : (yield* jevEntryQuoteExclusion(quote)) === JevEntryExclusion.Spread
    const spreadBps =
      quote.bidPrice > 0 && quote.askPrice >= quote.bidPrice
        ? ((quote.askPrice - quote.bidPrice) / ((quote.askPrice + quote.bidPrice) / 2)) * 10_000
        : 0
    const quoteAgeMs = pricingAgeMs(snapshot, quote.eventAt)
    const ingestedAgeMs = quote.ingestedAt === undefined ? undefined : pricingAgeMs(snapshot, quote.ingestedAt)
    const observedQuote: ObservedMarketQuoteInput | undefined =
      ctx.observedRanking === true
        ? {
            symbol: quote.symbol,
            bidPrice: quote.bidPrice,
            askPrice: quote.askPrice,
            bidSize: quote.bidSize,
            askSize: quote.askSize,
            ageMs: quoteAgeMs,
            maximumQuoteAgeMs: snapshot.manifest.maximumQuoteAgeMs,
            ...(ingestedAgeMs === undefined ? {} : { ingestedAgeMs }),
            excluded: index.exclusionsBySymbol.has(symbol),
          }
        : undefined
    const built = yield* buildXenonV59CandidateContext(
      snapshot,
      index,
      ctx,
      wideRecovered,
      spreadBps,
      isV60,
      observedQuote,
      spreadAdmissionMode !== undefined && v60HoldMinutes !== undefined && policyBaseHoldMinutes !== undefined
        ? {
            spreadAdmissionMode,
            effectiveHoldMinutes: v60HoldMinutes,
            policyBaseHoldMinutes,
          }
        : undefined,
    )
    const openingHistory = precomputedOpeningHistory ?? openingHistoryFor(observation, ctx, index)
    if (openingHistory === null)
      return yield* unavailable('Missing history or price discontinuity at the Xenon open for ' + symbol)
    const material = yield* indexedRequestMaterial(
      snapshot,
      symbol,
      observation,
      null,
      index,
      ctx.observedRanking === true,
    )
    const candidateState = material.numericalState.candidate
    const { latestIexBar } = built
    const orderFlowEnabled = usesXenonCompletedOrderFlow(observation.protocol) && latestIexBar !== undefined
    const regularSession = orderFlowEnabled
      ? isContinuousMarket(snapshot.manifest.calendar)
        ? undefined
        : regularEquitySessions(snapshot.manifest.calendar).find(
            (entry) => entry.date === snapshot.manifest.sessionDate,
          )
      : undefined
    if (orderFlowEnabled && regularSession === undefined) {
      return yield* unavailable('Completed 5s order flow requires a regular equity session')
    }
    const completedOrderFlow =
      orderFlowEnabled && regularSession !== undefined
        ? yield* buildCompleted5sOrderFlowEvidence({
            symbol,
            observedAt: snapshot.manifest.observedAt,
            sessionOpenAt: regularSession.openAt,
            sessionCloseAt: regularSession.closeAt,
            buckets: observation.hftOfiBuckets?.[symbol],
          })
        : undefined
    const benchmarkTechnical =
      orderFlowEnabled && regularSession !== undefined
        ? extractObservedBenchmarkTechnicalEvidence({
            bars: indexedBarsBySymbol(snapshot, index).get('SPY')?.bars ?? [],
            source: snapshot.manifest,
            eligibleSymbols: index.symbols,
            excludedSymbols: index.excludedSymbolSet,
            sessionDate: snapshot.manifest.sessionDate,
            sessionOpenAt: regularSession.openAt,
            sessionCloseAt: regularSession.closeAt,
            rangeEndAt: snapshot.manifest.rangeEndAt,
            observedAt: snapshot.manifest.observedAt,
            technical: index.technicalBySymbol.get('SPY')?.value,
            technicalAvailableAtMs: index.technicalBySymbol.get('SPY')?.availableAtMs,
          })
        : undefined
    const taSignalEvidence =
      orderFlowEnabled && regularSession !== undefined
        ? yield* buildObservedTaSignalEvidenceFromManifest({
            feed: snapshot.manifest.feed,
            symbol,
            sessionOpenAt: regularSession.openAt,
            sessionCloseAt: regularSession.closeAt,
            windowEndAt: snapshot.manifest.rangeEndAt,
            observedAt: snapshot.manifest.observedAt,
            manifestTaSignals: snapshot.manifest.streaming.taSignals,
          })
        : undefined
    const taSignals =
      orderFlowEnabled && taSignalEvidence !== undefined && latestIexBar !== undefined
        ? classifyTaSignalsContext({
            evidence: taSignalEvidence,
            side: ctx.order.side,
            referencePrice:
              quote.bidPrice > 0 && quote.askPrice >= quote.bidPrice
                ? 0.5 * (quote.bidPrice + quote.askPrice)
                : latestIexBar.close,
          })
        : undefined
    const webullTapeEvidence =
      orderFlowEnabled && regularSession !== undefined
        ? yield* buildObservedWebullTapeEvidenceFromManifest({
            feed: snapshot.manifest.feed,
            symbol,
            sessionOpenAt: regularSession.openAt,
            sessionCloseAt: regularSession.closeAt,
            observedAt: snapshot.manifest.observedAt,
            maximumFreshAgeMs: snapshot.manifest.maximumQuoteAgeMs,
            manifestWebull: snapshot.manifest.streaming.webull,
          })
        : undefined
    const webullTape =
      orderFlowEnabled && webullTapeEvidence !== undefined
        ? classifyWebullTapeContext({
            evidence: webullTapeEvidence,
            side: ctx.order.side,
            iexQuote: { bid: quote.bidPrice, ask: quote.askPrice },
          })
        : undefined
    const prior = orderFlowEnabled ? observation.xenonHistory?.at(-1) : undefined
    const prices = prior?.symbols[symbol]
    const priorSessionPrices =
      prior !== undefined &&
      prices?.open !== undefined &&
      prices.closingBars?.at(-1)?.[4] === prices.close &&
      built.bars[0]?.minuteBeforeWindowEnd === ctx.signalMinute + 1
        ? { sessionDate: prior.sessionDate, open: prices.open, close: prices.close }
        : undefined
    const supplemental =
      latestIexBar === undefined
        ? {}
        : {
            ...(taSignals === undefined ? {} : { taSignals }),
            ...(webullTape === undefined ? {} : { webullTape }),
            marketContext: orderFlowEnabled
              ? sessionMarketContext(
                  marketContextWithBenchmarkTechnicalForCandidate({
                    side: ctx.order.side,
                    symbol,
                    windowEndAt: snapshot.manifest.rangeEndAt,
                    observedAt: snapshot.manifest.observedAt,
                    iexLastBarAtMs: latestIexBar.barAtMs,
                    iexLastOpenMicros: latestIexBar.openMicros,
                    iexLastCloseMicros: latestIexBar.closeMicros,
                    iexLastVolume: latestIexBar.volume,
                    webullContext: material.numericalState.webullContext,
                    macro: material.numericalState.macro,
                    candidateCloseVsSessionVwap: built.context.featureInputs.observedMarket?.closeVsSessionVwap,
                    benchmarkTechnical,
                  }),
                  priorSessionPrices,
                  built.bars[0],
                  ctx.signalMinute,
                  snapshot.manifest.sessionDate,
                )
              : marketContextForCandidate({
                  side: ctx.order.side,
                  symbol,
                  windowEndAt: snapshot.manifest.rangeEndAt,
                  observedAt: snapshot.manifest.observedAt,
                  iexLastBarAtMs: latestIexBar.barAtMs,
                  iexLastOpenMicros: latestIexBar.openMicros,
                  iexLastCloseMicros: latestIexBar.closeMicros,
                  iexLastVolume: latestIexBar.volume,
                  webullContext: material.numericalState.webullContext,
                  macro: material.numericalState.macro,
                }),
            tapeContext: orderFlowEnabled
              ? tapeContextWithOrderFlowForCandidate({
                  symbol,
                  side: ctx.order.side,
                  observedAt: snapshot.manifest.observedAt,
                  sessionOpenAt: regularSession!.openAt,
                  windowEndAt: snapshot.manifest.rangeEndAt,
                  maximumQuoteAgeMs: snapshot.manifest.maximumQuoteAgeMs,
                  bars: indexedBarsBySymbol(snapshot, index).get(symbol)?.bars ?? [],
                  quote: snapshot.latestQuotes[symbol],
                  latestTrade: indexedLatestTrades(snapshot, index).get(symbol),
                  excluded: index.exclusionsBySymbol.has(symbol),
                  source: {
                    feed: snapshot.manifest.feed,
                    delayClass: snapshot.manifest.delayClass,
                    universeId: snapshot.manifest.universeId,
                    universeSymbolHash: snapshot.manifest.universeSymbolHash,
                  },
                  completedOrderFlow,
                })
              : tapeContextForCandidate({
                  symbol,
                  observedAt: snapshot.manifest.observedAt,
                  windowEndAt: snapshot.manifest.rangeEndAt,
                  lastBarEventAt: latestIexBar.eventAt,
                  lastClose: latestIexBar.close,
                  maximumQuoteAgeMs: snapshot.manifest.maximumQuoteAgeMs,
                  session: material.numericalState.session,
                  candidate: candidateState,
                }),
          }
    const v60Economics =
      useV60Economics && v60HoldMinutes !== undefined && policyBaseHoldMinutes !== undefined
        ? yield* jevV60EntryEconomics({
            feeAt: snapshot.manifest.observedAt,
            protocol: observation.protocol,
            symbol,
            side: ctx.order.side,
            bidMicros: BigInt(material.funding.bidMicros),
            askMicros: BigInt(material.funding.askMicros),
            capitalMicros: material.funding.capitalMicros,
            preallocationPlannedNotionalMicros: ctx.order.notionalMicros,
            maximumHoldingMinutes: v60HoldMinutes,
            policyBaseHoldingMinutes: policyBaseHoldMinutes,
          })
        : undefined
    if (useV60Economics && v60Economics === null) {
      return yield* unavailable(`V60 entry economics cannot size a preallocation estimate for ${symbol}`)
    }
    const v60Execution =
      useV60Economics &&
      v60HoldMinutes !== undefined &&
      policyBaseHoldMinutes !== undefined &&
      spreadAdmissionMode !== undefined
        ? yield* buildV60EntryExecutionContext({
            feeAt: snapshot.manifest.observedAt,
            protocol: observation.protocol,
            symbol,
            side: ctx.order.side,
            tag: ctx.order.tag,
            stopBps: ctx.stopBps,
            observedRanking: ctx.observedRanking === true,
            spreadAdmissionMode,
            effectiveHoldingMinutes: v60HoldMinutes,
            policyBaseHoldingMinutes: policyBaseHoldMinutes,
          })
        : undefined
    return {
      ...material,
      chartSource: { ...material.chartSource, bars: built.bars },
      numericalState: {
        ...material.numericalState,
        ...(benchmarkTechnical === undefined ? {} : { benchmarkTechnical }),
        ...(v60HoldMinutes === undefined
          ? {}
          : useV60Economics
            ? {
                task: { ...material.numericalState.task, horizonMinutes: v60HoldMinutes },
                ...(v60Economics === undefined ? {} : { entryEconomics: v60Economics }),
                ...(v60Execution === undefined ? {} : { execution: v60Execution }),
              }
            : {
                task: { ...material.numericalState.task, horizonMinutes: v60HoldMinutes },
                ...(material.numericalState.entryEconomics === null
                  ? {}
                  : {
                      entryEconomics: {
                        ...material.numericalState.entryEconomics,
                        maximumHoldingMinutes: v60HoldMinutes,
                      },
                    }),
              }),
        candidate: {
          ...candidateState,
          bars1m: built.bars,
          ...(completedOrderFlow === undefined ? {} : { completedOrderFlow }),
          ...(taSignalEvidence === undefined ? {} : { taSignalEvidence }),
          ...(webullTapeEvidence === undefined ? {} : { webullTapeEvidence }),
          ...(built.context.featureInputs.observedMarket?.technicalAvailability === 'MISSING'
            ? { technicalIndicators: null, technicalAvailability: 'UNAVAILABLE' }
            : {}),
        },
        xenonCandidate: {
          ...built.context,
          featureInputs: { ...built.context.featureInputs, ...supplemental },
          ...(openingHistory === undefined ? {} : { openingHistory }),
          ...(priorSessionPrices === undefined ? {} : { priorSessionPrices }),
          ...(setupBindingContext === undefined
            ? {}
            : {
                setupBinding: makeJevSetupProposalBinding(
                  {
                    protocolHash: setupBindingContext.protocolHash,
                    authorityGenerationHash: observation.authorityGenerationHash,
                    observationHash: observation.contentHash,
                    availableAt: snapshot.manifest.observedAt,
                    expiresAt: setupBindingContext.expiresAt,
                    proposalHash: yield* hashXenonSetupProposal({
                      symbol,
                      side: built.context.side,
                      tag: built.context.tag,
                      stopBps: built.context.stopBps,
                      entryPriceMicros: built.context.entryPriceMicros,
                      stopPriceMicros: built.context.stopPriceMicros,
                      originatingMinute: built.context.originatingMinute,
                      signalMinute: built.context.signalMinute,
                      originatingBarCloseMicros: built.context.originatingBarCloseMicros,
                    }),
                    companionSetHash: setupBindingContext.companionSetHash,
                    questionSetHash: isV62 ? v62XenonJevPolicyHash : v60OrderFlowXenonJevPolicyHash,
                    recordedFlagsHash: setupBindingContext.recordedFlagsHash,
                    symbol,
                    side: built.context.side,
                    groupTag: built.context.tag,
                  },
                  setupBindingContext.policy,
                ),
              }),
        },
      },
    } as EntryInferenceMaterial
  })

const indexedXenonRequest = (
  observation: Result.Result.Success<ReturnType<typeof reproduceJevCandidateObservation>>,
  ctx: XenonCandidateFeatureContext,
  index: SignalIndex,
  precomputedOpeningHistory?: ReturnType<typeof openingHistoryFor>,
  v60SemanticsMode: V60EntrySemanticsMode = 'active',
  setupBindingContext?: SetupBindingBuildContext,
) =>
  Result.gen(function* () {
    const material = yield* buildIndexedXenonEntryMaterial(
      observation,
      ctx,
      index,
      precomputedOpeningHistory,
      v60SemanticsMode,
      setupBindingContext,
    )
    return yield* prepareEntryInferenceInput(
      material,
      setupBindingContext?.policy === undefined ? undefined : { servingPolicy: setupBindingContext.policy },
    )
  })

const buildXenonV59CandidateContext = (
  snapshot: StrategyMarketSnapshot,
  index: SignalIndex,
  ctx: XenonCandidateFeatureContext,
  wideRecovered: boolean,
  spreadBps: number,
  preserveRealTimestamps: boolean,
  observedQuote: ObservedMarketQuoteInput | undefined,
  v60Metadata?: {
    readonly spreadAdmissionMode: V60SpreadAdmissionMode
    readonly effectiveHoldMinutes: number
    readonly policyBaseHoldMinutes: number
  },
): Result.Result<
  {
    readonly context: XenonV59CandidateNumericalContext
    readonly bars: readonly {
      readonly minuteBeforeWindowEnd: number
      readonly open: number
      readonly high: number
      readonly low: number
      readonly close: number
      readonly volume: number
    }[]
    readonly latestIexBar?: {
      readonly eventAt: string
      readonly close: number
      readonly volume: number
      readonly barAtMs: number
      readonly openMicros: bigint
      readonly closeMicros: bigint
    }
  },
  JevContractError
> =>
  Result.gen(function* () {
    const calendar = snapshot.manifest.calendar
    if (isContinuousMarket(calendar)) return yield* unavailable('Xenon v59 requires a regular equity session calendar')
    const regularSession = regularEquitySessions(calendar).find((entry) => entry.date === snapshot.manifest.sessionDate)
    if (regularSession === undefined)
      return yield* unavailable('Xenon v59 requires a regular equity session definition')
    const openMs = Date.parse(regularSession.openAt)
    const openNanos = ctx.observedRanking === true ? intradayInstantNanos(regularSession.openAt) : 0n
    const series = indexedBarsBySymbol(snapshot, index).get(ctx.order.symbol)
    const symbolBars = series?.bars ?? []
    const symbolEventMs = series?.eventMs ?? []
    const byMinute = new Map<number, (typeof symbolBars)[number]>()
    for (let i = 0; i < symbolBars.length; i++) {
      const bar = symbolBars[i]!
      if (!bar.final) continue
      const minuteIndex = (symbolEventMs[i]! - openMs) / 60_000
      if (!Number.isInteger(minuteIndex) || minuteIndex < 0 || minuteIndex > ctx.signalMinute) continue
      if (ctx.observedRanking === true) {
        if (observedIexTime(bar, ctx.order.symbol, index) !== openNanos + BigInt(minuteIndex) * 60_000_000_000n) {
          continue
        }
        if (byMinute.has(minuteIndex)) {
          return yield* unavailable(`Duplicate Xenon bar for ${ctx.order.symbol} at minute ${minuteIndex}`)
        }
      }
      byMinute.set(minuteIndex, bar)
    }
    const orderedMinutes = [...byMinute.keys()].sort((a, b) => a - b)
    if (orderedMinutes.length === 0)
      return yield* unavailable(`Xenon v59 lacks causal session bars for ${ctx.order.symbol}`)
    const fullAscending = orderedMinutes.map((m, idx) => {
      const b = byMinute.get(m)!
      return {
        minuteBeforeWindowEnd: orderedMinutes.length - idx,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume,
      }
    })
    const fullVwap = computeCausalSessionVwap(fullAscending)
    let visibleBars: {
      readonly minuteBeforeWindowEnd: number
      readonly open: number
      readonly high: number
      readonly low: number
      readonly close: number
      readonly volume: number
    }[]
    let visibleVwap: number[]
    let windowStartMinute: number
    if (preserveRealTimestamps) {
      windowStartMinute = Math.max(0, ctx.signalMinute - 119)
      visibleBars = []
      visibleVwap = []
      for (let i = 0; i < orderedMinutes.length; i++) {
        const m = orderedMinutes[i]!
        if (m < windowStartMinute) continue
        const raw = fullAscending[i]!
        visibleBars.push({
          ...raw,
          minuteBeforeWindowEnd: ctx.signalMinute - m + 1,
        })
        visibleVwap.push(fullVwap[i]!)
      }
      if (visibleBars.length === 0) {
        return yield* unavailable(`Xenon v60 lacks causal session bars in chart window for ${ctx.order.symbol}`)
      }
    } else {
      const visibleStart = Math.max(0, fullAscending.length - 120)
      const visibleRaw = fullAscending.slice(visibleStart)
      visibleVwap = fullVwap.slice(visibleStart)
      visibleBars = visibleRaw.map((b, i) => ({
        ...b,
        minuteBeforeWindowEnd: visibleRaw.length - i,
      }))
      windowStartMinute = ctx.signalMinute - visibleBars.length + 1
    }
    const lookbackEndMinute = ctx.signalMinute
    const lookbackStartMinute = Math.max(ctx.signalLookbackStartMinute, windowStartMinute)
    const entryPriceMicros = ctx.originatingBarCloseMicros
    const stopPriceMicros = ctx.order.bracketMicros.stopPriceMicros
    const latestMinute = orderedMinutes.at(-1)!
    const technicalReceipt = index.technicalBySymbol.get(ctx.order.symbol)
    const latestBar = byMinute.get(latestMinute)!
    const latestIexBar =
      ctx.observedRanking === true
        ? {
            eventAt: latestBar.eventAt,
            close: latestBar.close,
            volume: latestBar.volume,
            barAtMs: openMs + latestMinute * 60_000,
            openMicros: yield* signalPriceMicros(latestBar.open, 'observed open').pipe(
              Result.mapError((cause) => new JevContractError({ message: 'Invalid observed opening price', cause })),
            ),
            closeMicros: yield* signalPriceMicros(latestBar.close, 'observed close').pipe(
              Result.mapError((cause) => new JevContractError({ message: 'Invalid observed closing price', cause })),
            ),
          }
        : undefined
    const observedMarket =
      latestIexBar !== undefined
        ? observedMarketForCandidate({
            technical: technicalReceipt?.value,
            technicalAvailableAtMs: technicalReceipt?.availableAtMs,
            symbol: ctx.order.symbol,
            sessionDate: snapshot.manifest.sessionDate,
            windowStartMs: openMs,
            windowEndMs: index.rangeEndMs,
            observedAt: snapshot.manifest.observedAt,
            observedAtMs: Date.parse(snapshot.manifest.observedAt),
            lastBarAtMs: latestIexBar.barAtMs,
            lastCloseMicros: latestIexBar.closeMicros,
            hasMinuteGaps: orderedMinutes.length !== ctx.signalMinute + 1,
            bars: orderedMinutes.map((m) => byMinute.get(m)!),
            side: ctx.order.side,
            ...(observedQuote === undefined ? {} : { quote: observedQuote }),
            barContext: computeObservedMarketBarContext({
              barsByMinute: byMinute,
              signalMinute: ctx.signalMinute,
              lookbackStartMinute: ctx.signalLookbackStartMinute,
              totalSessionMinutes: (Date.parse(regularSession.closeAt) - openMs) / 60_000,
              dvol10Usd: ctx.dvol10Usd,
            }),
          })
        : undefined
    const peerContext =
      ctx.observedRanking === true
        ? peerContextFromIndex(indexedXenonPeers(snapshot, ctx, index), ctx.order.symbol, ctx.order.side)
        : undefined
    if (entryPriceMicros <= 0n || stopPriceMicros <= 0n)
      return yield* unavailable(`Xenon v59 candidate ${ctx.order.symbol} lacks positive entry/stop prices`)
    const context: XenonV59CandidateNumericalContext = {
      schemaVersion: 'bayn.xenon-v59-candidate-context.v1',
      tag: ctx.order.tag as XenonOrderTag,
      side: ctx.order.side,
      stopBps: ctx.stopBps,
      entryPriceMicros: entryPriceMicros.toString(),
      stopPriceMicros: stopPriceMicros.toString(),
      lookbackStartMinute,
      lookbackEndMinute,
      originatingMinute: ctx.originatingMinute,
      signalMinute: ctx.signalMinute,
      originatingBarCloseMicros: ctx.originatingBarCloseMicros.toString(),
      visibleSessionVwap: visibleVwap,
      featureInputs: {
        ...(observedMarket === undefined ? {} : { observedMarket }),
        ...(peerContext === undefined ? {} : { peerContext }),
        symbol: ctx.order.symbol,
        tag: ctx.order.tag as XenonOrderTag,
        side: ctx.order.side,
        rawSignalValue: ctx.rawSignalValue,
        atr10Bps: ctx.atr10Bps,
        volScale: ctx.volScale,
        dvol10Usd: ctx.dvol10Usd,
        tobUsd: ctx.tobUsd,
        spreadBps,
        wideRecovered,
        stopBps: ctx.stopBps,
        ...(v60Metadata === undefined ? {} : v60Metadata),
      },
    }
    return latestIexBar === undefined ? { context, bars: visibleBars } : { context, bars: visibleBars, latestIexBar }
  })

type XenonV59PlanningMode = 'live' | 'legacy'

const xenonV59RequestForSymbol = (
  observation: Result.Result.Success<ReturnType<typeof reproduceJevCandidateObservation>>,
  symbol: string,
  mode: XenonV59PlanningMode = 'live',
  options?: JevTradingSignalOptions,
  v60SemanticsMode: V60EntrySemanticsMode = 'active',
  expiresAt?: string,
) => {
  const index = signalIndexFor(observation.snapshot)
  return (
    mode === 'legacy'
      ? Result.succeed<XenonSignalOptions>({ graceMinutes: 2 })
      : resolveXenonV59LiveSignalOptions(observation, index, options)
  ).pipe(
    Result.flatMap((xenonOptions) =>
      xenonEntryOrdersWithFeatures(
        observation,
        mode === 'legacy' ? { ...xenonOptions, ...pickJevTradingSignalOptions(options) } : xenonOptions,
      ),
    ),
    Result.flatMap((allContexts) =>
      Result.gen(function* () {
        const activePolicy = options?.servingPolicy ?? incumbentXenonServingPolicy
        const contexts =
          options?.servingPolicy === undefined
            ? allContexts
            : allContexts.filter((entry) => Result.isSuccess(lookupSetupByTag(activePolicy, entry.order.tag)))
        const ctx = contexts.find((entry) => entry.order.symbol === symbol)
        if (ctx === undefined) return yield* unavailable(`No Xenon v2d candidate leg for ${symbol}`)
        const setupBindingContext: SetupBindingBuildContext | undefined = usesSetupPolicyBinding(observation.protocol)
          ? {
              protocolHash: yield* canonicalHashV1Result(observation.protocol).pipe(
                Result.mapError(
                  (cause) => new JevContractError({ message: 'Jev source protocol cannot be hashed', cause }),
                ),
              ),
              expiresAt:
                expiresAt ??
                utcInstantFromEpochMillis(
                  Date.parse(observation.observedAt) + observation.protocol.inferenceValidityMs,
                ),
              companionSetHash: yield* hashXenonCompanionSet(
                contexts.map((entry) => ({
                  symbol: entry.order.symbol,
                  side: entry.order.side,
                  tag: entry.order.tag,
                  originatingMinute: entry.originatingMinute,
                })),
              ),
              recordedFlagsHash: hashRecordedEntryFlags(
                hasEnabledBaynFeatureFlag(options?.featureFlags)
                  ? formatRecordedEntryFeatureFlags(options.featureFlags)
                  : undefined,
              ),
              policy: activePolicy,
            }
          : undefined
        return yield* indexedXenonRequest(observation, ctx, index, undefined, v60SemanticsMode, setupBindingContext)
      }),
    ),
  )
}

export const makeJevTradingSignalRequest = (input: unknown, symbol: string, options?: JevTradingSignalOptions) =>
  reproduceJevCandidateObservation(input).pipe(
    Result.flatMap((observation) => {
      if (usesXenonJevSystemOneFilter(observation.protocol) && observation.portfolio.purpose === JevPurpose.Entry) {
        return xenonV59RequestForSymbol(observation, symbol, 'live', options)
      }
      return requestFromSnapshot(observation.snapshot, symbol, observation, null)
    }),
  )

export const reproduceJevRequestFromObservation = (
  request: JevEvaluationRequest,
  input: unknown,
  options?: JevTradingSignalOptions,
) =>
  reproduceJevCandidateObservation(input).pipe(
    Result.flatMap((observation) => reproduceJevRequestFromVerifiedObservation(request, observation, options)),
  )

export const reproduceJevRequestFromVerifiedObservation = (
  inputRequest: JevEvaluationRequest,
  observation: Result.Result.Success<ReturnType<typeof reproduceJevCandidateObservation>>,
  options?: JevTradingSignalOptions,
) =>
  Result.gen(function* () {
    const request = isPaperXenonV60OrNewerProtocol(observation.protocol)
      ? yield* decodeJevEvaluationRequest(inputRequest, options?.servingPolicy)
      : inputRequest
    if (
      request.cycleId !== observation.cycleId ||
      request.authorityGenerationHash !== observation.authorityGenerationHash ||
      request.snapshotId !== observation.snapshot.manifest.snapshotId ||
      request.observedAt !== observation.observedAt ||
      !observation.protocol.candidateSymbols.includes(request.symbol)
    )
      return yield* unavailable('Jev request does not belong to its reproduced observation')
    const isXenonEntry =
      usesXenonJevSystemOneFilter(observation.protocol) && observation.portfolio.purpose === JevPurpose.Entry
    if (isXenonEntry) {
      if (isPaperXenonV60OrNewerProtocol(observation.protocol)) {
        const semantics = classifyV60EntrySemantics(request.request)
        if (semantics === 'invalid') {
          return yield* unavailable('Jev request carries invalid or mixed V60 entry economics semantics')
        }
        const rebuilt = xenonV59RequestForSymbol(
          observation,
          request.symbol,
          'live',
          options,
          semantics,
          request.expiresAt,
        )
        if (Result.isSuccess(rebuilt) && rebuilt.success.requestHash === request.requestHash) return rebuilt.success
        return yield* unavailable('Jev request payload differs from the reproduced trading signals and questions')
      }
      const live = xenonV59RequestForSymbol(observation, request.symbol, 'live', options)
      if (Result.isSuccess(live) && live.success.requestHash === request.requestHash) return live.success
      if (isJevProtocolV59(observation.protocol)) {
        const legacy = xenonV59RequestForSymbol(observation, request.symbol, 'legacy', options)
        if (Result.isSuccess(legacy) && legacy.success.requestHash === request.requestHash) return legacy.success
      }
      return yield* unavailable('Jev request payload differs from the reproduced trading signals and questions')
    }
    const prepared = yield* requestFromSnapshot(
      observation.snapshot,
      request.symbol,
      observation,
      request.request.schemaVersion === 'bayn.entry-ablation-input.v1' ? request.request.selectionPolicy : null,
    )
    if (prepared.requestHash !== request.requestHash)
      return yield* unavailable('Jev request payload differs from the reproduced trading signals and questions')
    return prepared
  })

export interface JevTradingSignalOptions extends SessionReentrySourceOptions {
  readonly featureFlags?: BaynFeatureFlags
  readonly servingPolicy?: CompiledServingPolicy<AnySetupDefinition>
}

export const pickJevTradingSignalOptions = (options?: JevTradingSignalOptions): JevTradingSignalOptions | undefined => {
  const reentry = pickSessionReentrySourceOptions(options)
  if (
    options?.featureFlags === undefined &&
    options?.servingPolicy === undefined &&
    Object.keys(reentry).length === 0
  ) {
    return undefined
  }
  return {
    ...(options?.featureFlags === undefined ? {} : { featureFlags: options.featureFlags }),
    ...(options?.servingPolicy === undefined ? {} : { servingPolicy: options.servingPolicy }),
    ...reentry,
  }
}

const validateBaynFeatureFlags = (flags: unknown) =>
  Schema.decodeUnknownResult(
    BaynFeatureFlagsSchema,
    strictParseOptions,
  )(flags).pipe(Result.mapError((cause) => new JevContractError({ message: 'Invalid Jev feature flags', cause })))

const sameBaynFeatureFlags = (left?: BaynFeatureFlags, right?: BaynFeatureFlags): boolean =>
  Boolean(left?.xenonTripleRisk) === Boolean(right?.xenonTripleRisk) &&
  Boolean(left?.xenonObservedRanking) === Boolean(right?.xenonObservedRanking)

export const recordedJevBatchPlanSignalOptions = (
  plan: Pick<JevBatchPlan, 'featureFlags' | 'sessionReentry'>,
  explicitFeatureFlags?: BaynFeatureFlags,
): JevTradingSignalOptions | undefined => {
  const featureFlags =
    explicitFeatureFlags ??
    (plan.featureFlags === undefined ? undefined : recordedEntryFeatureFlagsToSnapshot(plan.featureFlags))
  return pickJevTradingSignalOptions({
    ...plan.sessionReentry,
    ...(featureFlags === undefined ? {} : { featureFlags }),
  })
}

const buildInstalledSetupEntryInput = (input: {
  readonly observation: Result.Result.Success<ReturnType<typeof reproduceJevCandidateObservation>>
  readonly index: SignalIndex
  readonly symbol: string
  readonly setup: AnySetupDefinition
  readonly leg: DispatchedSetupProposalLeg
  readonly policy: CompiledServingPolicy<AnySetupDefinition>
  readonly setupBindingContext: SetupBindingBuildContext | undefined
}) =>
  Result.gen(function* () {
    const { observation, index, symbol, setup, leg, policy, setupBindingContext } = input
    const { snapshot } = observation
    const material = yield* indexedRequestMaterial(snapshot, symbol, observation, null, index, false)
    const bars1m = material.chartSource.bars.slice(-120)
    const candidateState = material.numericalState.candidate
    const setupBinding =
      setupBindingContext === undefined
        ? undefined
        : makeJevSetupProposalBinding(
            {
              protocolHash: setupBindingContext.protocolHash,
              authorityGenerationHash: observation.authorityGenerationHash,
              observationHash: observation.contentHash,
              availableAt: snapshot.manifest.observedAt,
              expiresAt: setupBindingContext.expiresAt,
              proposalHash: leg.proposalHash,
              companionSetHash: setupBindingContext.companionSetHash,
              questionSetHash: yield* canonicalHashV1Result(setup.entry.questions).pipe(
                Result.mapError(
                  (cause) => new JevContractError({ message: 'Installed setup questions cannot be hashed', cause }),
                ),
              ),
              recordedFlagsHash: setupBindingContext.recordedFlagsHash,
              symbol,
              side: leg.side,
              groupTag: leg.tag,
            },
            policy,
          )
    const setupCandidate: SetupCandidateNumericalContext = {
      schemaVersion: 'bayn.setup-candidate-context.v1',
      setupId: setup.ref.setupId,
      setupFamily: setup.ref.family,
      setupVersion: setup.ref.version,
      setupVersionHash: setup.ref.versionHash,
      policyVersionHash: policy.policyVersionHash,
      symbol,
      tag: leg.tag,
      side: leg.side,
      notionalMicros: leg.notionalMicros,
      maximumHoldingMinutes: leg.maximumHoldingMinutes,
      bracketMicros: leg.bracketMicros,
      proposalHash: leg.proposalHash,
      entryFacts: leg.entryFacts as Schema.Json,
      ...(leg.positionSourceMeta === undefined
        ? {}
        : {
            positionSourceMeta: leg.positionSourceMeta as Record<string, Schema.Json>,
          }),
      ...(setupBinding === undefined ? {} : { setupBinding }),
    }
    return yield* prepareEntryInferenceInput(
      {
        ...material,
        chartSource: { ...material.chartSource, bars: bars1m },
        numericalState: {
          ...material.numericalState,
          candidate: {
            ...candidateState,
            bars1m,
          },
          setupCandidate,
        },
      },
      { servingPolicy: policy },
    )
  })

const buildSetupProposalContext = (input: {
  readonly observation: Result.Result.Success<ReturnType<typeof reproduceJevCandidateObservation>>
  readonly index: SignalIndex
  readonly sessionClosedRoundTrips: SetupProposalContext['sessionClosedRoundTrips']
  readonly sessionIncompleteSymbols: SetupProposalContext['sessionIncompleteSymbols']
}): SetupProposalContext => {
  const { observation, index, sessionClosedRoundTrips, sessionIncompleteSymbols } = input
  const { snapshot, protocol, portfolio } = observation
  const { manifest } = snapshot
  const occupiedSymbols = portfolio.brokerState.positions
    .filter((position) => BigInt(position.quantityAtoms) !== 0n)
    .map((position) => position.symbol)
  const closeAt = regularEquitySessionCloseAt(manifest.calendar, manifest.sessionDate)
  const inRegular = equityClockSession(manifest.observedAt, closeAt) === 'regular'
  const shortEligibleSymbols = inRegular
    ? (manifest.candidateSymbols ?? []).filter((symbol) =>
        equityShortIsEligible(
          observation.equityShortEligibility?.[symbol],
          portfolio.brokerState.account.accountId,
          symbol,
          manifest.observedAt,
        ),
      )
    : []
  const latestQuotes: Record<string, SetupProposalContext['latestQuotes'][string]> = {}
  for (const [symbol, quote] of Object.entries(snapshot.latestQuotes)) {
    latestQuotes[symbol] = {
      symbol: quote.symbol,
      eventAt: quote.eventAt,
      ...(quote.ingestedAt === undefined ? {} : { ingestedAt: quote.ingestedAt }),
      bidPrice: quote.bidPrice,
      askPrice: quote.askPrice,
      bidSize: quote.bidSize,
      askSize: quote.askSize,
    }
  }
  return {
    sessionDate: manifest.sessionDate,
    observedAt: manifest.observedAt,
    rangeStartAt: manifest.rangeStartAt,
    rangeEndAt: manifest.rangeEndAt,
    decisionDelaySeconds: protocol.decisionDelaySeconds,
    calendar: manifest.calendar,
    bars: snapshot.bars.map((bar) => ({
      symbol: bar.symbol,
      eventAt: bar.eventAt,
      ingestedAt: bar.ingestedAt,
      channel: bar.channel,
      final: bar.final,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      volume: bar.volume,
      ...(bar.sourceOffset === undefined ? {} : { sourceOffset: bar.sourceOffset }),
    })),
    latestQuotes,
    candidateSymbols: manifest.candidateSymbols ?? [],
    excludedSymbols: index.excludedSymbolSet,
    occupiedSymbols,
    shortEligibleSymbols,
    maxConcurrentPositions: protocol.maximumPositions,
    availableBuyingPowerMicros: portfolio.brokerState.account.buyingPowerMicros,
    minimumOrderNotionalMicros: protocol.executionModel.precision.minimumBuyNotionalMicros,
    equityMicros: portfolio.brokerState.account.equityMicros,
    sessionClosedRoundTrips,
    sessionIncompleteSymbols,
  }
}

const batchFromObservation = (
  observation: Result.Result.Success<ReturnType<typeof reproduceJevCandidateObservation>>,
  expiresAt: string,
  planVersion: JevBatchPlanVersion,
  xenonMode: XenonV59PlanningMode = 'live',
  options?: JevTradingSignalOptions,
  includePlanFeatureFlags = true,
  v60SemanticsMode: V60EntrySemanticsMode = 'active',
) =>
  Result.gen(function* () {
    const validatedFlags =
      options?.featureFlags === undefined ? undefined : yield* validateBaynFeatureFlags(options.featureFlags)
    const validatedOptions = validatedFlags === undefined ? options : { ...options, featureFlags: validatedFlags }
    const { snapshot, protocol } = observation
    const manifest = snapshot.manifest
    if (Date.parse(expiresAt) !== Date.parse(observation.observedAt) + protocol.inferenceValidityMs)
      return yield* unavailable('Jev batch deadline must equal its source-controlled validity interval')
    if (manifest.candidateSymbols === undefined || manifest.candidateSymbols.length === 0)
      return yield* unavailable('Jev batch requires the complete recorded candidate universe')
    const index = signalIndexFor(snapshot)
    const heldSymbols =
      observation.portfolio.purpose === JevPurpose.Entry && observation.portfolio.concurrentDisjointPositions === true
        ? new Set(
            observation.portfolio.brokerState.positions
              .filter((position) => BigInt(position.quantityAtoms) !== 0n)
              .map((position) => position.symbol),
          )
        : undefined
    const concurrentCapacityReached = heldSymbols !== undefined && heldSymbols.size >= protocol.maximumPositions
    const deterministic =
      planVersion === JevBatchPlanVersion.V8 &&
      observation.portfolio.purpose === JevPurpose.Entry &&
      isJevProtocolV58(protocol)
    const xenonJevFilter =
      planVersion === JevBatchPlanVersion.V8 &&
      observation.portfolio.purpose === JevPurpose.Entry &&
      (usesXenonJevSystemOneFilter(protocol) || isDormantV62XenonProtocol(protocol))
    const activePolicy = validatedOptions?.servingPolicy ?? incumbentXenonServingPolicy
    const useInstalledWorkflowDispatch = xenonJevFilter && activePolicy.hasWorkflowSetups
    const isV60 = isJevProtocolV60OrNewer(protocol) || isDormantV62XenonProtocol(protocol)
    const protocolHash = yield* canonicalHashV1Result(protocol).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Jev source protocol cannot be hashed', cause })),
    )

    let resolvedLiveOptions: XenonSignalOptions | undefined
    let evaluatedXenonPlan: Result.Result.Success<ReturnType<typeof evaluateXenonPlanWithFullBasket>> | undefined
    let xenonV59Contexts: Map<string, XenonCandidateFeatureContext> | undefined
    let installedSetupLegs:
      | Map<string, { readonly setup: AnySetupDefinition; readonly leg: DispatchedSetupProposalLeg }>
      | undefined
    let workflowSessionReentry:
      | {
          readonly sessionClosedRoundTrips: SetupProposalContext['sessionClosedRoundTrips']
          readonly sessionIncompleteSymbols: SetupProposalContext['sessionIncompleteSymbols']
        }
      | undefined
    let workflowOriginatingMinutesBySymbol: Map<string, number> | undefined

    const groupIncumbentFeatureContexts = (
      featureContexts: readonly XenonCandidateFeatureContext[],
      policy: CompiledServingPolicy<AnySetupDefinition>,
      onlySetupIds?: ReadonlySet<string>,
    ) => {
      const grouped = new Map<string, ProposalLeg[]>()
      const metaByGroup = new Map<
        string,
        { readonly setup: AnySetupDefinition; readonly requiresCompletePair: boolean }
      >()
      const contextsBySymbol = new Map<string, XenonCandidateFeatureContext>()
      for (const ctx of featureContexts) {
        const setupResult = lookupSetupByTag(policy, ctx.order.tag)
        if (Result.isFailure(setupResult)) continue
        const setup = setupResult.success
        if (onlySetupIds !== undefined && !onlySetupIds.has(setup.ref.setupId)) continue
        contextsBySymbol.set(ctx.order.symbol, ctx)
        const groupKey = setup.requiresCompletePair ? setup.ref.setupId : `${setup.ref.setupId}:${ctx.order.symbol}`
        const existing = grouped.get(groupKey)
        const proposalLeg: ProposalLeg = { setupRef: setup.ref, symbol: ctx.order.symbol, side: ctx.order.side }
        if (existing === undefined) {
          grouped.set(groupKey, [proposalLeg])
          metaByGroup.set(groupKey, { setup, requiresCompletePair: setup.requiresCompletePair })
        } else {
          existing.push(proposalLeg)
        }
      }
      const groups: ProposalBatch<ProposalLeg>[] = [...grouped.entries()].map(([groupKey, legs]) => {
        const meta = metaByGroup.get(groupKey)!
        return {
          kind: 'PROPOSAL',
          setupRef: meta.setup.ref,
          groupKey,
          priority: meta.setup.priority,
          requiresCompletePair: meta.requiresCompletePair,
          legs,
        }
      })
      return { groups, contextsBySymbol }
    }

    if (useInstalledWorkflowDispatch) {
      const regularSession = isContinuousMarket(manifest.calendar)
        ? undefined
        : regularEquitySessions(manifest.calendar).find((entry) => entry.date === manifest.sessionDate)
      const openMs = regularSession === undefined ? Number.NaN : Date.parse(regularSession.openAt)
      const closeMs = regularSession === undefined ? Number.NaN : Date.parse(regularSession.closeAt)
      const totalMinutes =
        Number.isFinite(openMs) && Number.isFinite(closeMs) ? Math.round((closeMs - openMs) / 60_000) : 0
      const signalMinute = Number.isFinite(openMs) ? Math.floor((index.rangeEndMs - openMs) / 60_000) - 1 : -1
      const schedule = compileSetupSchedule(activePolicy, protocol)
      const dueMatch =
        totalMinutes > 0 && signalMinute >= 0 ? schedule.originatingMinuteFor(signalMinute, totalMinutes) : null
      const dueSetupIds = new Set(dueMatch?.dueSetupIds ?? [])
      const hasDueIncumbent = activePolicy.setups.some(
        (setup) => setup.workflow === undefined && dueSetupIds.has(setup.ref.setupId),
      )
      if (hasDueIncumbent) {
        resolvedLiveOptions =
          xenonMode !== 'legacy'
            ? yield* resolveXenonV59LiveSignalOptions(observation, index, validatedOptions)
            : undefined
        evaluatedXenonPlan = yield* evaluateXenonPlanWithFullBasket(
          observation,
          resolvedLiveOptions ?? { graceMinutes: 2, ...pickJevTradingSignalOptions(validatedOptions) },
        )
      }
      const reentryHistory =
        resolvedLiveOptions !== undefined
          ? {
              sessionClosedRoundTrips: resolvedLiveOptions.sessionClosedRoundTrips ?? [],
              sessionIncompleteSymbols: resolvedLiveOptions.sessionIncompleteSymbols ?? [],
            }
          : isXenonSessionReentryGateProtocol(protocol)
            ? yield* resolveCausalSessionReentry({
                ...pickSessionReentrySourceOptions(validatedOptions),
                brokerOrders: observation.portfolio.brokerState.orders,
                sessionDate: manifest.sessionDate,
                accountId: observation.portfolio.brokerState.account.accountId,
                cutoffAt: manifest.observedAt,
                feeModel: protocol.executionModel,
              })
            : {
                sessionClosedRoundTrips: validatedOptions?.sessionClosedRoundTrips ?? [],
                sessionIncompleteSymbols: validatedOptions?.sessionIncompleteSymbols ?? [],
              }
      workflowSessionReentry = reentryHistory
      const dueWorkflowSetups = activePolicy.workflowSetups.filter((setup) => dueSetupIds.has(setup.ref.setupId))
      const { groups: incumbentGroups, contextsBySymbol: incumbentCtxBySymbol } =
        evaluatedXenonPlan === undefined
          ? {
              groups: [] as ProposalBatch<ProposalLeg>[],
              contextsBySymbol: new Map<string, XenonCandidateFeatureContext>(),
            }
          : groupIncumbentFeatureContexts(evaluatedXenonPlan.featureContexts, activePolicy, dueSetupIds)
      const workflowGroups: ProposalBatch<DispatchedSetupProposalLeg>[] = []
      const workflowSetupByGroupKey = new Map<string, AnySetupDefinition>()
      if (dueWorkflowSetups.length > 0) {
        const proposalContext = buildSetupProposalContext({
          observation,
          index,
          sessionClosedRoundTrips: reentryHistory.sessionClosedRoundTrips,
          sessionIncompleteSymbols: reentryHistory.sessionIncompleteSymbols,
        })
        for (const setup of dueWorkflowSetups) {
          const evaluation = setup.workflow!.propose(proposalContext)
          for (const batch of evaluation.batches) {
            workflowGroups.push(batch)
            workflowSetupByGroupKey.set(batch.groupKey, setup)
          }
        }
      }
      const combinedGroups: ProposalBatch<ProposalLeg>[] = [...incumbentGroups, ...workflowGroups]
      const resolved = resolveSetupGroupConflicts(combinedGroups)
      const bounded = boundAdmittedSetupGroups(resolved.admitted, activePolicy)
      const admittedIncumbentSymbols = new Set<string>()
      installedSetupLegs = new Map()
      workflowOriginatingMinutesBySymbol = new Map()
      for (const group of bounded.admitted) {
        const workflowSetup = workflowSetupByGroupKey.get(group.groupKey)
        if (workflowSetup !== undefined) {
          for (const leg of group.legs) {
            installedSetupLegs.set(leg.symbol, {
              setup: workflowSetup,
              leg: leg as DispatchedSetupProposalLeg,
            })
            workflowOriginatingMinutesBySymbol.set(
              leg.symbol,
              originatingMinuteForSetup(workflowSetup, signalMinute, totalMinutes, protocol) ??
                dueMatch?.originatingMinute ??
                signalMinute,
            )
          }
        } else {
          for (const leg of group.legs) admittedIncumbentSymbols.add(leg.symbol)
        }
      }
      xenonV59Contexts = new Map(
        [...incumbentCtxBySymbol.entries()].filter(([symbol]) => admittedIncumbentSymbols.has(symbol)),
      )
    } else {
      resolvedLiveOptions =
        xenonJevFilter && xenonMode !== 'legacy'
          ? yield* resolveXenonV59LiveSignalOptions(observation, index, validatedOptions)
          : undefined
      evaluatedXenonPlan = xenonJevFilter
        ? yield* evaluateXenonPlanWithFullBasket(
            observation,
            resolvedLiveOptions ?? { graceMinutes: 2, ...pickJevTradingSignalOptions(validatedOptions) },
          )
        : undefined
      xenonV59Contexts =
        evaluatedXenonPlan === undefined
          ? undefined
          : (() => {
              // Bound admitted setup groups before sealing requests while preserving incumbent basket order.
              const { groups: proposalGroups } = groupIncumbentFeatureContexts(
                evaluatedXenonPlan.featureContexts,
                activePolicy,
              )
              const bounded = boundAdmittedSetupGroups(proposalGroups, activePolicy)
              const admittedSymbols = new Set<string>()
              for (const group of bounded.admitted) {
                for (const leg of group.legs) admittedSymbols.add(leg.symbol)
              }
              return new Map(
                evaluatedXenonPlan.featureContexts
                  .filter((ctx) => admittedSymbols.has(ctx.order.symbol))
                  .map((ctx) => [ctx.order.symbol, ctx]),
              )
            })()
    }
    const xenonSelectionExclusions = evaluatedXenonPlan?.selectionExclusions
    const activeFlags =
      includePlanFeatureFlags &&
      xenonJevFilter &&
      xenonMode !== 'legacy' &&
      (isPaperXenonV60OrNewerProtocol(protocol) || isDormantV62XenonProtocol(protocol)) &&
      hasEnabledBaynFeatureFlag(validatedOptions?.featureFlags)
        ? validatedOptions.featureFlags
        : undefined
    const recordedFlags = activeFlags === undefined ? undefined : formatRecordedEntryFeatureFlags(activeFlags)
    const setupPolicyBound = xenonJevFilter && (usesSetupPolicyBinding(protocol) || isDormantV62XenonProtocol(protocol))
    const setupBindingContext: SetupBindingBuildContext | undefined =
      setupPolicyBound && (xenonV59Contexts !== undefined || installedSetupLegs !== undefined)
        ? {
            protocolHash,
            expiresAt,
            companionSetHash: yield* hashXenonCompanionSet([
              ...[...(xenonV59Contexts?.values() ?? [])].map((entry) => ({
                symbol: entry.order.symbol,
                side: entry.order.side,
                tag: entry.order.tag,
                originatingMinute: entry.originatingMinute,
              })),
              ...[...(installedSetupLegs?.entries() ?? [])].map(([symbol, entry]) => ({
                symbol,
                side: entry.leg.side,
                tag: entry.leg.tag,
                originatingMinute: workflowOriginatingMinutesBySymbol?.get(symbol) ?? 0,
              })),
            ]),
            recordedFlagsHash: hashRecordedEntryFlags(recordedFlags),
            policy: activePolicy,
          }
        : undefined
    const candidates: PreparedJevBatchCandidate[] = []
    for (const symbol of manifest.candidateSymbols) {
      const excluded = index.exclusionsBySymbol.get(symbol)
      if (excluded !== undefined) {
        const candidate = yield* decodeCandidateExclusion({
          ...excluded,
          status: JevCandidatePlanStatus.Excluded,
        })
        candidates.push(candidate)
        continue
      }
      if (concurrentCapacityReached || heldSymbols?.has(symbol) === true) {
        candidates.push({
          symbol,
          status: JevCandidatePlanStatus.Excluded,
          reason: JevEntryExclusion.ConcurrentPositionOccupied,
          message: concurrentCapacityReached
            ? 'Concurrent position capacity is already filled'
            : 'Symbol is already held in an open concurrent position',
        })
        continue
      }
      const xenonV59Context = xenonV59Contexts?.get(symbol)
      const installedSetupLeg = installedSetupLegs?.get(symbol)
      if (xenonJevFilter && xenonV59Context === undefined && installedSetupLeg === undefined) {
        candidates.push({
          symbol,
          status: JevCandidatePlanStatus.Excluded,
          reason: JevEntryExclusion.DeterministicSignal,
          message: 'No Xenon v2d candidate leg for this window',
        })
        continue
      }
      if (
        !deterministic &&
        !xenonJevFilter &&
        planVersion === JevBatchPlanVersion.V8 &&
        observation.portfolio.purpose === JevPurpose.Entry &&
        hasCompositeEntryProtocol(protocol) &&
        !hasCompleteObstructionWindow(
          indexedBarsBySymbol(snapshot, index).get(symbol)?.eventMs ?? [],
          (index.rangeEndMs - index.rangeStartMs) / 60_000,
          (ms) => (index.rangeEndMs - ms) / 60_000,
        )
      ) {
        candidates.push({
          symbol,
          status: JevCandidatePlanStatus.Excluded,
          reason: JevEntryExclusion.IncompleteObstructionWindow,
          message: 'Target obstruction requires at least five complete, contiguous one-minute bars',
        })
        continue
      }
      if (observation.portfolio.purpose === JevPurpose.Entry && xenonJevFilter) {
        const quote = snapshot.latestQuotes[symbol]
        if (quote === undefined) return yield* unavailable('Xenon v59 requires a current quote for each candidate leg')
        const entryExclusion = yield* jevTradeAnchoredQuoteExclusion({
          snapshot,
          symbol,
          policy: tradeAnchoredEntryPolicyForProtocol(protocol),
        })
        if (entryExclusion !== null) {
          candidates.push({
            symbol,
            status: JevCandidatePlanStatus.Excluded,
            reason: entryExclusion,
            message:
              entryExclusion === JevEntryExclusion.Spread
                ? 'Verified entry quote exceeds the maximum spread'
                : 'Verified entry quote has no two-sided displayed size',
          })
          continue
        }
      }
      const openingHistory =
        xenonV59Context !== undefined ? openingHistoryFor(observation, xenonV59Context, index) : undefined
      if (openingHistory === null) {
        candidates.push({
          symbol,
          status: JevCandidatePlanStatus.Excluded,
          reason: JevEntryExclusion.IncompleteObstructionWindow,
          message: 'Missing or discontinuous prior closing bars for the opening chart',
        })
        continue
      }
      const prepared = deterministic
        ? undefined
        : xenonJevFilter
          ? undefined
          : yield* requestFromSnapshot(
              snapshot,
              symbol,
              observation,
              planVersion === JevBatchPlanVersion.Ablation ? EntryAblationSelection.LowestModeledLoss : null,
            )
      if (observation.portfolio.purpose === JevPurpose.Entry) {
        if (hasPostStopCooldownProtocol(protocol) || isDormantV62XenonProtocol(protocol)) {
          const cooldownSides = symbolPostStopCooldownSides(
            observation.portfolio.sessionStoppedSides,
            symbol,
            postStopCooldownWindowForProtocol(protocol, snapshot.manifest.observedAt),
          )
          const longBlocked = cooldownSides.includes('LONG')
          const shortAvailable =
            !cooldownSides.includes('SHORT') &&
            equityClockSession(
              snapshot.manifest.observedAt,
              regularEquitySessionCloseAt(snapshot.manifest.calendar, snapshot.manifest.sessionDate),
            ) === 'regular' &&
            equityShortIsEligible(
              observation.equityShortEligibility?.[symbol],
              observation.portfolio.brokerState.account.accountId,
              symbol,
              snapshot.manifest.observedAt,
            )
          const xenonPlannedSideBlocked =
            isV60 &&
            xenonJevFilter &&
            ((xenonV59Context !== undefined && cooldownSides.includes(xenonV59Context.order.side)) ||
              (installedSetupLeg !== undefined && cooldownSides.includes(installedSetupLeg.leg.side)))
          if (xenonPlannedSideBlocked || (longBlocked && !shortAvailable)) {
            candidates.push({
              symbol,
              status: JevCandidatePlanStatus.Excluded,
              reason: JevEntryExclusion.PostStopCooldown,
              message: xenonPlannedSideBlocked
                ? `Symbol is within its post-stop cooldown window for planned ${xenonV59Context?.order.side ?? installedSetupLeg!.leg.side} direction`
                : usesTimedAlphaFilter(protocol)
                  ? 'Symbol is within its post-stop cooldown window for all eligible directions'
                  : 'Symbol already experienced a protective stop-out in this session for all eligible directions',
            })
            continue
          }
        }
        const quote = snapshot.latestQuotes[symbol]
        if (quote === undefined && deterministic)
          return yield* unavailable('Xenon requires a current quote for each available candidate')
        if (quote !== undefined && !xenonJevFilter) {
          const entryExclusion =
            usesTimedAlphaFilter(protocol) && instrumentMarket(symbol) === MarketKind.Equity
              ? yield* jevTradeAnchoredQuoteExclusion({
                  snapshot,
                  symbol,
                  policy: tradeAnchoredEntryPolicyForProtocol(protocol),
                })
              : yield* jevEntryQuoteExclusion(quote)
          if (entryExclusion !== null) {
            candidates.push({
              symbol,
              status: JevCandidatePlanStatus.Excluded,
              reason: entryExclusion,
              message:
                entryExclusion === JevEntryExclusion.Spread
                  ? 'Verified entry quote exceeds the maximum spread'
                  : 'Verified entry quote has no two-sided displayed size',
            })
            continue
          }
        }
      }
      const finalPrepared =
        xenonJevFilter && xenonV59Context !== undefined
          ? yield* indexedXenonRequest(
              observation,
              xenonV59Context,
              index,
              openingHistory,
              v60SemanticsMode,
              setupBindingContext,
            )
          : xenonJevFilter && installedSetupLeg !== undefined
            ? yield* buildInstalledSetupEntryInput({
                observation,
                index,
                symbol,
                setup: installedSetupLeg.setup,
                leg: installedSetupLeg.leg,
                policy: activePolicy,
                setupBindingContext,
              })
            : prepared
      if (finalPrepared === undefined) {
        candidates.push({
          symbol,
          status: JevCandidatePlanStatus.Excluded,
          reason: JevEntryExclusion.DeterministicSignal,
          message: 'Xenon computes this signal directly from the recorded observation without provider inference',
        })
        continue
      }
      const request = yield* prepareJevEvaluationRequest(
        {
          schemaVersion: 'bayn.jev-evaluation-request.v3',
          cycleId: observation.cycleId,
          authorityGenerationHash: observation.authorityGenerationHash,
          snapshotId: manifest.snapshotId,
          symbol,
          observedAt: manifest.observedAt,
          expiresAt,
        },
        finalPrepared,
      )
      candidates.push({ symbol, status: JevCandidatePlanStatus.Requested, request })
    }
    const { sessionClosedRoundTrips = [], sessionIncompleteSymbols = [] } =
      resolvedLiveOptions ?? workflowSessionReentry ?? {}
    const prepared = yield* prepareJevBatchPlan(
      {
        ...(recordedFlags === undefined ? {} : { featureFlags: recordedFlags }),
        ...(setupPolicyBound ? { setupPolicyHash: servingPolicyHashForCompiledPolicy(activePolicy) } : {}),
        ...(sessionClosedRoundTrips.length > 0 || sessionIncompleteSymbols.length > 0
          ? { sessionReentry: { sessionClosedRoundTrips, sessionIncompleteSymbols } }
          : {}),
        schemaVersion: planVersion,
        cycleId: observation.cycleId,
        authorityGenerationHash: observation.authorityGenerationHash,
        observationHash: observation.contentHash,
        protocolHash,
        snapshotId: manifest.snapshotId,
        observedAt: manifest.observedAt,
        expiresAt,
      },
      candidates,
      xenonJevFilter ? validatedOptions?.servingPolicy : undefined,
    )
    if (resolvedLiveOptions !== undefined) {
      preparedBatchXenonLiveOptions.set(prepared, resolvedLiveOptions)
    }
    if (xenonSelectionExclusions !== undefined && xenonSelectionExclusions.length > 0) {
      preparedBatchSelectionExclusions.set(prepared, xenonSelectionExclusions)
    }
    return prepared
  })

export const makeJevTradingSignalBatch = (input: {
  readonly observation: unknown
  readonly expiresAt: string
  readonly planVersion: JevBatchPlanVersion
  readonly options?: JevTradingSignalOptions
}) =>
  reproduceJevCandidateObservation(input.observation).pipe(
    Result.flatMap((observation) =>
      batchFromObservation(observation, input.expiresAt, input.planVersion, 'live', input.options),
    ),
    Result.map(({ plan }) => plan),
  )

const PreparedBatchTypeId: unique symbol = Symbol('PreparedJevBatch')

export interface PreparedJevBatch {
  readonly [PreparedBatchTypeId]: true
  readonly plan: JevBatchPlan
  readonly preparedPlan: PreparedJevBatchPlan
  readonly source: OwnedJevObservation
}

// The source is frozen, but V60 flags and session history arrive separately
// on a retry. Keep their original binding private to the in-memory preparation.
const preparedBatchInputs = createInternalSlot<string | null>('bayn.jev.preparedBatch')
const preparedBatchXenonLiveOptions = new WeakMap<PreparedJevBatchPlan, XenonSignalOptions>()
const preparedBatchSelectionExclusions = new WeakMap<PreparedJevBatchPlan, readonly ObservedP2SelectionExclusion[]>()

export const xenonLiveSignalOptionsForPreparedBatch = (batch: PreparedJevBatch): XenonSignalOptions | undefined =>
  preparedBatchXenonLiveOptions.get(batch.preparedPlan)

/**
 * Returns in-memory first-decisive selection exclusions emitted during batch preparation
 * without mutating `JevBatchPlan` bytes/hashes or issuing extra DB writes.
 */
export const selectionExclusionsForPreparedBatch = (
  batch: PreparedJevBatch | PreparedJevBatchPlan,
): readonly ObservedP2SelectionExclusion[] => {
  const plan = 'preparedPlan' in batch ? batch.preparedPlan : batch
  return preparedBatchSelectionExclusions.get(plan) ?? []
}

export const isPreparedJevBatch = (batch: unknown): batch is PreparedJevBatch => preparedBatchInputs.has(batch)

const signalInputsHash = (options?: JevTradingSignalOptions) => {
  const picked = pickJevTradingSignalOptions(options)
  if (picked === undefined) {
    return canonicalHashV1Result({}).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Cannot bind Jev signal inputs', cause })),
    )
  }
  const { servingPolicy, ...rest } = picked
  const includePolicyHash =
    servingPolicy !== undefined && servingPolicy.policyVersionHash !== incumbentXenonServingPolicy.policyVersionHash
  return canonicalHashV1Result(
    includePolicyHash ? { ...rest, servingPolicyHash: servingPolicy.policyVersionHash } : rest,
  ).pipe(Result.mapError((cause) => new JevContractError({ message: 'Cannot bind Jev signal inputs', cause })))
}

export const prepareJevTradingSignalBatch = (
  source: OwnedJevObservation,
  expiresAt: string,
  planVersion: JevBatchPlanVersion,
  options?: JevTradingSignalOptions,
) =>
  Result.gen(function* () {
    if (!isOwnedJevObservation(source)) return yield* unavailable('Jev batch requires an independently verified source')
    const preparedPlan = yield* batchFromObservation(source.verified, expiresAt, planVersion, 'live', options)
    const batch: PreparedJevBatch = {
      [PreparedBatchTypeId]: true,
      plan: preparedPlan.plan,
      preparedPlan,
      source,
    }
    const bindInputs =
      isPaperXenonV60OrNewerProtocol(source.verified.protocol) && source.verified.portfolio.purpose === JevPurpose.Entry
    // Warm decisions resume from the admitted cut, not the account's entire fill ledger.
    const admittedInputs = bindInputs
      ? yield* signalInputsHash({
          ...batch.plan.sessionReentry,
          ...(options?.featureFlags === undefined ? {} : { featureFlags: options.featureFlags }),
          ...(options?.servingPolicy === undefined ? {} : { servingPolicy: options.servingPolicy }),
        })
      : null
    preparedBatchInputs.attach(batch, admittedInputs)
    return Object.freeze(batch)
  })

const legacyXenonBatchPlans = new WeakSet<PreparedJevBatchPlan>()
export const isLegacyXenonBatchPlan = (plan: PreparedJevBatchPlan) => legacyXenonBatchPlans.has(plan)

const resolveV60BatchSemanticsMode = (
  plan: JevBatchPlan,
  allowRetainedV60Semantics: boolean,
): Result.Result<V60EntrySemanticsMode, JevContractError> => {
  let detected: V60EntrySemanticsMode | undefined
  for (const candidate of plan.candidates) {
    if (candidate.status !== JevCandidatePlanStatus.Requested) continue
    if (candidate.request.request.numericalState['setupCandidate'] !== undefined) continue
    const kind = classifyV60EntrySemantics(candidate.request.request)
    if (kind === 'invalid') {
      return unavailable('Jev batch carries invalid or mixed V60 entry economics semantics')
    }
    if (detected === undefined) {
      detected = kind
    } else if (detected !== kind) {
      return unavailable('Jev batch mixes active and retained V60 entry semantics')
    }
  }
  const resolved = detected ?? 'active'
  if (resolved === 'retained_pre_economics' && !allowRetainedV60Semantics) {
    return unavailable('Live V60 batch requires active V60 entry economics semantics')
  }
  return Result.succeed(resolved)
}

const reproduceXenonCompatibleBatch = (
  observation: Result.Result.Success<ReturnType<typeof reproduceJevCandidateObservation>>,
  plan: JevBatchPlan,
  options?: JevTradingSignalOptions,
  allowRetainedV60Semantics = true,
) =>
  Result.gen(function* () {
    const validatedFlags =
      options?.featureFlags === undefined ? undefined : yield* validateBaynFeatureFlags(options.featureFlags)
    const validatedOptions =
      options === undefined
        ? undefined
        : validatedFlags === undefined
          ? options
          : { ...options, featureFlags: validatedFlags }
    const { expiresAt, schemaVersion, batchId: expectedBatchId, sessionReentry, featureFlags: recordedFlags } = plan
    // Journal and study readers have only the saved cut. Explicit admission inputs
    // must still prove their closes and flags rather than borrowing them from a different cut.
    const includePlanFeatureFlags = recordedFlags !== undefined
    let effectiveOptions: JevTradingSignalOptions | undefined
    if (recordedFlags !== undefined) {
      const planFlags = recordedEntryFeatureFlagsToSnapshot(recordedFlags)
      if (
        !isPaperXenonV60OrNewerProtocol(observation.protocol) ||
        observation.portfolio.purpose !== JevPurpose.Entry ||
        !hasEnabledBaynFeatureFlag(planFlags)
      ) {
        return yield* unavailable('Jev batch feature flags apply only to V60 paper entry batches')
      }
      if (validatedOptions !== undefined && !sameBaynFeatureFlags(validatedOptions.featureFlags, planFlags)) {
        return yield* unavailable('Feature flags differ from the admitted batch')
      }
      effectiveOptions = {
        ...(sessionReentry === undefined ? {} : { sessionIncompleteSymbols: sessionReentry.sessionIncompleteSymbols }),
        ...(validatedOptions ?? sessionReentry),
        ...(options?.servingPolicy === undefined ? {} : { servingPolicy: options.servingPolicy }),
        featureFlags: planFlags,
      }
    } else {
      effectiveOptions = {
        ...(sessionReentry === undefined ? {} : { sessionIncompleteSymbols: sessionReentry.sessionIncompleteSymbols }),
        ...(validatedOptions ?? sessionReentry),
        ...(options?.servingPolicy === undefined ? {} : { servingPolicy: options.servingPolicy }),
      }
    }
    const v60SemanticsMode =
      isPaperXenonV60OrNewerProtocol(observation.protocol) && observation.portfolio.purpose === JevPurpose.Entry
        ? yield* resolveV60BatchSemanticsMode(plan, allowRetainedV60Semantics)
        : 'active'
    const live = yield* batchFromObservation(
      observation,
      expiresAt,
      schemaVersion,
      'live',
      effectiveOptions,
      includePlanFeatureFlags,
      v60SemanticsMode,
    )
    if (live.plan.batchId === expectedBatchId) return live
    if (
      recordedFlags === undefined &&
      isJevProtocolV59(observation.protocol) &&
      observation.portfolio.purpose === JevPurpose.Entry
    ) {
      const legacy = yield* batchFromObservation(
        observation,
        expiresAt,
        schemaVersion,
        'legacy',
        validatedOptions,
        false,
      )
      if (legacy.plan.batchId === expectedBatchId) {
        legacyXenonBatchPlans.add(legacy)
        return legacy
      }
    }
    return yield* unavailable('Jev batch requests or candidate universe differ from the reproduced source')
  })

export const reproducePreparedJevTradingSignalBatchEvidence = (
  batch: PreparedJevBatch,
  options?: JevTradingSignalOptions,
) =>
  Result.gen(function* () {
    const original = preparedBatchInputs.get(batch)
    if (original === undefined) return yield* unavailable('Jev batch requires its owned preparation')
    const { plan } = batch
    const observation = batch.source.verified
    // A sizing-only change can reproduce the same requests. Never reuse
    // answers by symbol when the new inputs would produce a different batch.
    const preparedPlan =
      original === null || original === (yield* signalInputsHash(options))
        ? batch.preparedPlan
        : yield* reproduceXenonCompatibleBatch(observation, plan, options, false)
    return { observation, plan, preparedPlan }
  })

export const reproduceDecodedJevTradingSignalBatchEvidence = (
  inputObservation: Parameters<typeof reproduceDecodedJevCandidateObservation>[0],
  plan: JevBatchPlan,
  options?: JevTradingSignalOptions,
) =>
  Result.gen(function* () {
    const { batchId, ...material } = plan
    if ((yield* canonicalHashV1Result(material)) !== batchId)
      return yield* unavailable('Stored Jev batch identity differs')
    const observation = yield* reproduceDecodedJevCandidateObservation(inputObservation)
    const preparedPlan = yield* reproduceXenonCompatibleBatch(observation, plan, options)
    return { observation, plan: preparedPlan.plan, preparedPlan }
  })

export const reproduceJevTradingSignalBatchEvidence = (
  inputObservation: unknown,
  input: unknown,
  options?: JevTradingSignalOptions,
) =>
  Result.gen(function* () {
    const plan = isVerifiedJevBatchPlan(input, options?.servingPolicy)
      ? input
      : yield* Result.gen(function* () {
          const decoded = yield* decodeBatchPlan(input)
          const { batchId, ...material } = decoded
          if ((yield* canonicalHashV1Result(material)) !== batchId)
            return yield* unavailable('Stored Jev batch identity differs')
          return decoded
        })
    // The matching rebuilt plan verifies the supplied requests through the original observation.
    const observation = yield* reproduceJevCandidateObservation(inputObservation)
    const preparedPlan = yield* reproduceXenonCompatibleBatch(observation, plan, options)
    return { observation, plan: preparedPlan.plan, preparedPlan }
  })

export const reproduceJevTradingSignalBatch = (
  observation: unknown,
  input: unknown,
  options?: JevTradingSignalOptions,
) => reproduceJevTradingSignalBatchEvidence(observation, input, options).pipe(Result.map(({ plan }) => plan))
