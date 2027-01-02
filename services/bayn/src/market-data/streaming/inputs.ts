import { MarketKind } from '../../instruments'
import { marketHistoryMinutes } from '../history'
import { isContinuousMarket, regularEquitySessions, snapshotMarketCloseAt } from '../../market-hours'
import { nativeFeatureMatchesBars, rollingWindowStartMs } from '../features/native-feature'
import { isCryptoMarketFeature } from '../features/crypto-contract'
import { Result } from 'effect'

import {
  IntradaySnapshotFailure,
  IntradaySnapshotPurpose,
  usesCompletedBarBenchmark,
  usesOptionalSpyBars,
  usesWindowTradeEvidence,
  type IntradayBar,
  type IntradayQuote,
  type IntradayTrade,
  type IntradayCandidateExclusion,
  type IntradaySnapshotQuery,
  type ObservedPricingQuoteState,
} from '../intraday/model'
import { intradayAgeNanos, intradayInstantNanos, millisecondsAsNanos } from '../intraday/time'
import {
  candidateAvailability,
  compareRecords,
  latestQuotes,
  validateBarCoverage,
  validateBarStructure,
  validateIdentity,
  validateSourceTopics,
  verifyIntradaySnapshotQuery,
} from '../intraday/verification'
import {
  marketFeatureClockSkewAllowanceMs,
  MarketFeatureDefinition,
  rollingFeatureDefinitionMaterial,
} from '../features/contract'
import { sha256 } from '../../hash'
import {
  canonicalBarMinuteKey,
  discardedRejectionsOverlap,
  observedBarsAt,
  observedQuoteAt,
  type LiveReadableProjection,
  type ObservedMarketValue,
} from './projection'
import type { HistorySequence } from './ring-buffer'
import {
  isTechnicalFeatureV4,
  technicalFeatureMatchesBars,
  type TechnicalMarketFeature,
} from '../features/technical-contract'
import { technicalReceiptAvailableAt } from './technical-projection'
import { taSignalsSnapshotEvidence } from './ta-signals-projection'
import { webullSnapshotEvidence } from './webull-projection'
import type { StreamingFeatureReceipt } from './snapshot'

const failure = (reason: IntradaySnapshotFailure['reason'], message: string, cause?: unknown) =>
  new IntradaySnapshotFailure({ reason, message, ...(cause === undefined ? {} : { cause }) })
const observedWithin = <A>(entry: ObservedMarketValue<A>, observedAtMs: number) => entry.availableAtMs <= observedAtMs
const rollingFeatureDefinitionHash = sha256(JSON.stringify(rollingFeatureDefinitionMaterial))

export const missingMinuteBars = (bars: readonly IntradayBar[], startAt: string, endAt: string) => {
  const start = intradayInstantNanos(startAt)
  const end = intradayInstantNanos(endAt)
  const present = new Set(bars.map((bar) => intradayInstantNanos(bar.eventAt)))
  const missing: string[] = []
  for (let at = start; at < end; at += 60_000_000_000n)
    if (!present.has(at)) missing.push(new Date(Number(at / 1_000_000n)).toISOString())
  return missing
}

const tickUnavailable = (
  evictedThroughMs: number | undefined,
  history: HistorySequence<ObservedMarketValue<unknown>> | undefined,
  observedAtMs: number,
): boolean =>
  evictedThroughMs !== undefined &&
  (evictedThroughMs > observedAtMs ||
    // Between an eviction and the next arrival, an absent tick is lost evidence, even for optional trades.
    (history !== undefined && !history.some((entry) => observedWithin(entry, observedAtMs))))

const hasEvictedObservation = (
  state: LiveReadableProjection,
  request: IntradaySnapshotQuery,
  symbols: readonly string[],
  observedAtMs: number,
): boolean => {
  const liquidation = request.purpose === IntradaySnapshotPurpose.Liquidation
  const pricing = request.purpose === IntradaySnapshotPurpose.EntryPricing
  const readsBars = !liquidation && !pricing
  const readsTrades = request.purpose === undefined || pricing
  const startKey = readsBars ? canonicalBarMinuteKey(request.rangeStartAt) : ''
  const endKey = readsBars ? canonicalBarMinuteKey(request.rangeEndAt) : ''
  for (const symbol of symbols) {
    if (readsBars) {
      const oldest = state.fullBarWindowStarts.get(symbol)
      if (oldest !== undefined && oldest > startKey) return true
      const revisions = state.minimumBarRevisionObservationMs.get(symbol)
      if (revisions !== undefined && state.minimumObservationMs > observedAtMs) {
        for (const [minuteKey, floor] of revisions) {
          if (minuteKey >= startKey && minuteKey < endKey && floor > observedAtMs) return true
        }
      }
      if (usesOptionalSpyBars(request, symbol)) continue
    }
    if (tickUnavailable(state.minimumQuoteObservationMs.get(symbol), state.quoteHistory.get(symbol), observedAtMs))
      return true
    if (
      readsTrades &&
      tickUnavailable(state.minimumTradeObservationMs.get(symbol), state.tradeHistory.get(symbol), observedAtMs)
    )
      return true
  }
  return false
}

/** A negative result proves no candidate is ready at this cut. Snapshot verification owns admission. */
export const hasObservedEntryFeature = (state: LiveReadableProjection, query: IntradaySnapshotQuery): boolean => {
  const verified = verifyIntradaySnapshotQuery(query)
  if (Result.isFailure(verified)) return false
  const request = verified.success
  if (request.purpose !== undefined) return false
  const observedAtMs = Date.parse(request.observedAt)
  const rangeStartMs = Date.parse(request.rangeStartAt)
  const rangeEndMs = Date.parse(request.rangeEndAt)
  const start = intradayInstantNanos(request.rangeStartAt)
  const end = intradayInstantNanos(request.rangeEndAt)
  const symbols = request.symbols ?? request.universe
  const source = state.sources.get(request.universeId)
  const inputTopics = Object.values(source?.topics ?? request.sourceTopics)
  if (
    hasEvictedObservation(state, request, symbols, observedAtMs) ||
    inputTopics.some((topic) => discardedRejectionsOverlap(state, rangeStartMs, topic))
  )
    return false
  const marketCloseAt = snapshotMarketCloseAt(request.calendar, request.sessionDate, request.observedAt)
  if (marketCloseAt === undefined) return false
  if (state.rejections.size > 0) {
    const topics = [
      ...inputTopics,
      ...Object.values(request.sourceTopics),
      ...[...state.features.values()]
        .flat()
        .filter((entry) => request.universe.includes(entry.value.material.symbol))
        .map((entry) => entry.topic),
    ]
    for (const [key, history] of state.rejections) {
      if (!topics.some((topic) => key.startsWith(`${topic}:`))) continue
      if (history.some((entry) => entry.availableAtMs >= rangeStartMs && entry.availableAtMs <= observedAtMs))
        return false
    }
  }
  const expectedEquityFeatureStartMs = Math.max(
    rangeEndMs - marketHistoryMinutes[MarketKind.Equity] * 60_000,
    rangeStartMs,
  )
  const symbolReady = (symbol: string): boolean => {
    const symbolRequest: IntradaySnapshotQuery = { ...request, symbols: [symbol] }
    const quote = observedQuoteAt(state, symbol, observedAtMs)
    const trade = state.tradeHistory.get(symbol)?.findLast((entry) => observedWithin(entry, observedAtMs))
    const symbolQuotes = quote !== undefined && intradayInstantNanos(quote.value.eventAt) >= start ? [quote.value] : []
    const symbolTrades = trade !== undefined && intradayInstantNanos(trade.value.eventAt) >= start ? [trade.value] : []
    if (!usesCompletedBarBenchmark(request, symbol)) {
      const latest = latestQuotes(symbolRequest, symbolQuotes, symbolTrades, marketFeatureClockSkewAllowanceMs)
      if (Result.isFailure(latest)) return false
      if (
        Result.isFailure(
          validateIdentity(
            symbolRequest,
            [...symbolQuotes, ...symbolTrades],
            marketCloseAt,
            true,
            undefined,
            marketFeatureClockSkewAllowanceMs,
          ),
        )
      )
        return false
      const pricingEvidence = usesWindowTradeEvidence(request, symbol)
        ? [latest.success[symbol]]
        : [latest.success[symbol], symbolTrades.at(-1)]
      if (
        pricingEvidence.some(
          (evidence) =>
            evidence !== undefined &&
            intradayAgeNanos(request.observedAt, evidence.eventAt) > millisecondsAsNanos(request.maximumQuoteAgeMs),
        )
      )
        return false
    }
    const matchingFeatures = (state.features.get(symbol) ?? []).filter(
      (candidate) =>
        candidate.availableAtMs <= observedAtMs &&
        (isCryptoMarketFeature(candidate.value) || candidate.value.material.sessionDate === request.sessionDate) &&
        (isCryptoMarketFeature(candidate.value)
          ? rollingWindowStartMs(candidate.value) >= rangeStartMs
          : rollingWindowStartMs(candidate.value) === expectedEquityFeatureStartMs) &&
        candidate.value.material.windowEndMs === rangeEndMs,
    )
    if (matchingFeatures.length === 0) return false
    const observedBars = observedBarsAt(state, symbol, start, end, observedAtMs)
    const publicationBars: IntradayBar[] = []
    const rawBars: IntradayBar[] = []
    for (const bar of observedBars) {
      const publication = bar.firstPublication
      if (
        publication !== undefined &&
        (publication.availableAtMs > observedAtMs || publication.sequence >= bar.sequence)
      )
        return false
      rawBars.push(bar.value)
      publicationBars.push((publication ?? bar).value)
    }
    if (
      Result.isFailure(validateSourceTopics(symbolRequest, rawBars, symbolQuotes, symbolTrades)) ||
      Result.isFailure(
        validateIdentity(
          symbolRequest,
          rawBars,
          request.rangeEndAt,
          false,
          undefined,
          marketFeatureClockSkewAllowanceMs,
        ),
      ) ||
      Result.isFailure(validateBarStructure(symbolRequest, rawBars, marketFeatureClockSkewAllowanceMs)) ||
      Result.isFailure(
        validateIdentity(
          symbolRequest,
          publicationBars,
          request.rangeEndAt,
          false,
          undefined,
          marketFeatureClockSkewAllowanceMs,
        ),
      ) ||
      Result.isFailure(validateBarStructure(symbolRequest, publicationBars, marketFeatureClockSkewAllowanceMs)) ||
      Result.isFailure(validateBarCoverage(symbolRequest, publicationBars, marketFeatureClockSkewAllowanceMs))
    )
      return false
    return matchingFeatures.some((candidate) => {
      const windowStartNanos = BigInt(rollingWindowStartMs(candidate.value)) * 1_000_000n
      const matched = nativeFeatureMatchesBars(
        candidate.value,
        rawBars.filter((bar) => intradayInstantNanos(bar.eventAt) >= windowStartNanos),
      )
      return Result.isSuccess(matched) && matched.success
    })
  }
  const candidates = new Set(request.candidateSymbols)
  for (const symbol of symbols) {
    if (!candidates.has(symbol) && !usesOptionalSpyBars(request, symbol) && !symbolReady(symbol)) return false
  }
  return request.candidateSymbols !== undefined && request.candidateSymbols.length > 0
    ? request.candidateSymbols.some((symbol) => symbolReady(symbol))
    : true
}

const rejectedStreamingInput = (
  state: LiveReadableProjection,
  request: IntradaySnapshotQuery,
  rangeStartMs: number,
  observedAtMs: number,
): IntradaySnapshotFailure | undefined => {
  if (state.rejections.size === 0) return undefined
  // Liquidation reads only the requested quotes. An unidentifiable rejection still blocks the entire partition.
  const held =
    request.purpose === IntradaySnapshotPurpose.Liquidation ? new Set(request.symbols ?? request.universe) : undefined
  const topics =
    held !== undefined
      ? [request.sourceTopics.quotes]
      : [
          ...Object.values(request.sourceTopics),
          ...[...state.features.values()]
            .flat()
            .filter((entry) => request.universe.includes(entry.value.material.symbol))
            .map((entry) => entry.topic),
        ]
  for (const [key, history] of state.rejections) {
    if (!topics.some((topic) => key.startsWith(`${topic}:`))) continue
    const rejection = history.find(
      (entry) =>
        entry.availableAtMs >= rangeStartMs &&
        entry.availableAtMs <= observedAtMs &&
        (held === undefined || entry.symbol === undefined || held.has(entry.symbol)),
    )
    if (rejection !== undefined)
      return failure('rows', `Streaming partition ${key} contains rejected input: ${rejection.reason}`)
  }
  return undefined
}

const loadSnapshotQuoteState: ObservedPricingQuoteState = { _tag: 'LoadSnapshot' }

/**
 * Classifies whether a healthy liquidation cut holds a genuinely transient stale quote.
 * Absent, withdrawn, invalid, unbootstrapped, or sustained stale quotes return LoadSnapshot
 * so the strict snapshot stage still records and alerts on the outage.
 */
export const inspectObservedPricingQuote = (
  state: LiveReadableProjection,
  query: IntradaySnapshotQuery,
  sustainedStaleAfterMs: number,
): ObservedPricingQuoteState => {
  const verified = verifyIntradaySnapshotQuery(query)
  if (Result.isFailure(verified)) return loadSnapshotQuoteState
  const request = verified.success
  if (
    request.purpose !== IntradaySnapshotPurpose.Liquidation ||
    !Number.isSafeInteger(sustainedStaleAfterMs) ||
    sustainedStaleAfterMs <= request.maximumQuoteAgeMs
  )
    return loadSnapshotQuoteState
  const symbols = request.symbols ?? request.universe
  if (symbols.length === 0) return loadSnapshotQuoteState
  const observedAtMs = Date.parse(request.observedAt)
  const rangeStartMs = Date.parse(request.rangeStartAt)
  if (
    hasEvictedObservation(state, request, symbols, observedAtMs) ||
    discardedRejectionsOverlap(state, rangeStartMs, request.sourceTopics.quotes)
  )
    return loadSnapshotQuoteState
  const marketCloseAt = snapshotMarketCloseAt(request.calendar, request.sessionDate, request.observedAt)
  if (marketCloseAt === undefined) return loadSnapshotQuoteState
  if (rejectedStreamingInput(state, request, rangeStartMs, observedAtMs) !== undefined) return loadSnapshotQuoteState
  const expectedDelayMs = request.delayClass === 'delayed_15m_consolidated' ? 15 * 60_000 : 0
  const minimumDelay = millisecondsAsNanos(expectedDelayMs - marketFeatureClockSkewAllowanceMs)
  const maximumDelay = millisecondsAsNanos(
    expectedDelayMs + request.maximumQuoteAgeMs + marketFeatureClockSkewAllowanceMs,
  )
  const maximumQuoteAgeNanos = millisecondsAsNanos(request.maximumQuoteAgeMs)
  const sustainedStaleAfterNanos = millisecondsAsNanos(sustainedStaleAfterMs)
  let stalestTransient:
    | { readonly symbol: string; readonly eventAt: string; readonly quoteAgeNanos: bigint }
    | undefined
  for (const symbol of symbols) {
    const quote = observedQuoteAt(state, symbol, observedAtMs)
    if (quote === undefined || quote.value.bidPrice <= 0 || quote.value.askPrice <= 0) return loadSnapshotQuoteState
    const quoteAgeNanos = intradayAgeNanos(request.observedAt, quote.value.eventAt)
    if (quoteAgeNanos < 0n || quoteAgeNanos >= sustainedStaleAfterNanos) return loadSnapshotQuoteState
    if (
      Result.isFailure(validateSourceTopics(request, [], [quote.value], [])) ||
      Result.isFailure(
        validateIdentity(request, [quote.value], marketCloseAt, true, undefined, marketFeatureClockSkewAllowanceMs),
      )
    )
      return loadSnapshotQuoteState
    const availabilityDelay = intradayAgeNanos(quote.value.ingestedAt, quote.value.eventAt)
    if (availabilityDelay < minimumDelay || availabilityDelay > maximumDelay) return loadSnapshotQuoteState
    if (
      quoteAgeNanos > maximumQuoteAgeNanos &&
      (stalestTransient === undefined || quoteAgeNanos > stalestTransient.quoteAgeNanos)
    ) {
      stalestTransient = { symbol, eventAt: quote.value.eventAt, quoteAgeNanos }
    }
  }
  if (stalestTransient === undefined) return loadSnapshotQuoteState
  return {
    _tag: 'TransientStaleQuote',
    symbol: stalestTransient.symbol,
    eventAt: stalestTransient.eventAt,
    quoteAgeMs: Math.floor(Number(stalestTransient.quoteAgeNanos) / 1_000_000),
  }
}

/** Shared input policy only. This does not issue live snapshot or broker authority. */
export const selectStreamingInputs = (state: LiveReadableProjection, query: IntradaySnapshotQuery) =>
  Result.gen(function* () {
    const request = yield* verifyIntradaySnapshotQuery(query)
    const observedAtMs = Date.parse(request.observedAt)
    const rangeStartMs = Date.parse(request.rangeStartAt)
    const rangeEndMs = Date.parse(request.rangeEndAt)
    const start = intradayInstantNanos(request.rangeStartAt)
    const end = intradayInstantNanos(request.rangeEndAt)
    const symbols = request.symbols ?? request.universe
    const source = state.sources.get(request.universeId)
    const technicalTopic = source?.topics.technicalFeatures
    const taSignalsTopic = source?.topics.taSignals
    const inputTopics = Object.values(source?.topics ?? request.sourceTopics)
    const observationEvicted = hasEvictedObservation(state, request, symbols, observedAtMs)
    if (
      observationEvicted ||
      (request.purpose === IntradaySnapshotPurpose.Liquidation ? [request.sourceTopics.quotes] : inputTopics).some(
        (topic) => discardedRejectionsOverlap(state, rangeStartMs, topic),
      )
    )
      return yield* Result.fail(
        failure('not-ready', 'Streaming projection has no complete retained cut for this observation'),
      )
    const marketCloseAt = snapshotMarketCloseAt(request.calendar, request.sessionDate, request.observedAt)
    if (marketCloseAt === undefined)
      return yield* Result.fail(failure('request', 'Streaming snapshot has no bound exchange session'))
    const candidates = new Set(request.candidateSymbols)
    const entries: ObservedMarketValue<IntradayBar | IntradayQuote | IntradayTrade>[] = []
    const featureReceipts: StreamingFeatureReceipt[] = []
    const barPublications: ObservedMarketValue<IntradayBar>[] = []
    const publicationBars: IntradayBar[] = []
    const technicalReceipts: StreamingFeatureReceipt<TechnicalMarketFeature>[] = []
    const featureExclusions: IntradayCandidateExclusion[] = []
    const missingRangeCompletionBars = new Set<string>()
    const rejection = rejectedStreamingInput(state, request, rangeStartMs, observedAtMs)
    if (rejection !== undefined) return yield* Result.fail(rejection)
    const expectedEquityFeatureStartMs = Math.max(
      rangeEndMs - marketHistoryMinutes[MarketKind.Equity] * 60_000,
      rangeStartMs,
    )
    for (const symbol of symbols) {
      const quote = observedQuoteAt(state, symbol, observedAtMs)
      if (
        request.purpose !== undefined &&
        request.purpose !== IntradaySnapshotPurpose.PositionCheckpoint &&
        request.purpose !== IntradaySnapshotPurpose.ProtectionExcursion &&
        request.purpose !== IntradaySnapshotPurpose.BreadthRegime
      ) {
        if (quote !== undefined && intradayInstantNanos(quote.value.eventAt) >= start) entries.push(quote)
        if (request.purpose === IntradaySnapshotPurpose.EntryPricing) {
          const trade = state.tradeHistory.get(symbol)?.findLast((entry) => observedWithin(entry, observedAtMs))
          if (trade !== undefined && intradayInstantNanos(trade.value.eventAt) >= start) entries.push(trade)
        }
        continue
      }
      const bars = observedBarsAt(state, symbol, start, end, observedAtMs)
      if (
        request.purpose === IntradaySnapshotPurpose.ProtectionExcursion &&
        (request.allowSparseExcursionBars === true
          ? bars.length === 0
          : bars.length !== (rangeEndMs - rangeStartMs) / 60_000)
      )
        return yield* Result.fail(
          failure(
            'not-ready',
            request.allowSparseExcursionBars === true
              ? 'Protection excursion requires at least one completed post-fill bar'
              : 'Protection excursion requires complete post-fill bars',
          ),
        )
      if (request.purpose === IntradaySnapshotPurpose.PositionCheckpoint && bars.length !== 1)
        return yield* Result.fail(failure('not-ready', 'Position checkpoint awaits the completed minute'))
      entries.push(...bars)
      for (const bar of bars) {
        const publication = bar.firstPublication
        publicationBars.push((publication ?? bar).value)
        if (publication !== undefined) {
          if (publication.availableAtMs > observedAtMs || publication.sequence >= bar.sequence)
            return yield* Result.fail(failure('not-ready', 'Bar publication witness is outside the observed cut'))
          barPublications.push(publication)
        }
      }
      const optionalSpy = usesOptionalSpyBars(request, symbol)
      if (!optionalSpy && quote !== undefined && intradayInstantNanos(quote.value.eventAt) >= start) entries.push(quote)
      if (request.purpose !== undefined) continue
      if (!optionalSpy) {
        const trade = state.tradeHistory.get(symbol)?.findLast((entry) => observedWithin(entry, observedAtMs))
        if (trade !== undefined && intradayInstantNanos(trade.value.eventAt) >= start) entries.push(trade)
      }
      if (technicalTopic !== undefined && (!optionalSpy || bars.length > 0)) {
        for (const candidate of state.technicalFeatures.get(symbol) ?? []) {
          if (
            candidate.topic !== technicalTopic ||
            !technicalReceiptAvailableAt(state, candidate, observedAtMs) ||
            candidate.value.material.sessionDate !== request.sessionDate ||
            (isTechnicalFeatureV4(candidate.value)
              ? candidate.value.material.windowStartMs !== rangeStartMs
              : candidate.value.material.windowStartMs > rangeStartMs) ||
            candidate.value.material.windowEndMs !== rangeEndMs
          )
            continue
          const matched = technicalFeatureMatchesBars(
            candidate.value,
            bars.map((entry) => entry.value),
            rangeStartMs,
          )
          if (Result.isFailure(matched) || !matched.success) continue
          technicalReceipts.push({
            topic: candidate.topic,
            partition: candidate.partition,
            offset: candidate.offset,
            availableAtMs: candidate.availableAtMs,
            sequence: candidate.sequence,
            value: candidate.value,
          })
          break
        }
      }
      if (optionalSpy) continue
      let selected: StreamingFeatureReceipt | undefined
      for (const candidate of state.features.get(symbol) ?? []) {
        if (candidate.availableAtMs > observedAtMs) continue
        const crypto = isCryptoMarketFeature(candidate.value)
        if (!crypto && candidate.value.material.sessionDate !== request.sessionDate) continue
        const candidateStartMs = rollingWindowStartMs(candidate.value)
        if (
          (crypto ? candidateStartMs < rangeStartMs : candidateStartMs !== expectedEquityFeatureStartMs) ||
          candidate.value.material.windowEndMs !== rangeEndMs
        )
          continue
        const candidateStart = millisecondsAsNanos(candidateStartMs)
        const matches = yield* nativeFeatureMatchesBars(
          candidate.value,
          bars
            .filter((entry) => intradayInstantNanos(entry.value.eventAt) >= candidateStart)
            .map((entry) => entry.value),
        ).pipe(Result.mapError((cause) => failure('identity', 'Streaming feature inputs failed verification', cause)))
        if (!matches) continue
        selected = {
          topic: candidate.topic,
          partition: candidate.partition,
          offset: candidate.offset,
          availableAtMs: candidate.availableAtMs,
          sequence: candidate.sequence,
          value: candidate.value,
        }
        break
      }
      if (
        request.benchmarkSymbols?.includes(symbol) === true &&
        (selected === undefined ||
          !bars.some((bar) => intradayInstantNanos(bar.value.eventAt) === end - 60_000_000_000n))
      )
        return yield* Result.fail(
          new IntradaySnapshotFailure({
            reason: 'not-ready',
            message: `Required completed-bar benchmark is unavailable for ${symbol}`,
            facts: { symbol, eventAt: request.rangeEndAt },
          }),
        )
      if (selected !== undefined) featureReceipts.push(selected)
      else if (candidates.has(symbol)) {
        let message = 'matching complete rolling feature is unavailable'
        if (request.candidateEvidencePolicy !== undefined) {
          const present = new Set(bars.map((bar) => intradayInstantNanos(bar.value.eventAt)))
          const missing = missingMinuteBars(
            bars.map((bar) => bar.value),
            request.rangeStartAt,
            request.rangeEndAt,
          )
          if (!present.has(end - 60_000_000_000n)) missingRangeCompletionBars.add(symbol)
          message =
            missing.length > 0
              ? `rolling window lacks ${missing.length} of ${Number((end - start) / 60_000_000_000n)} required minute bars: ${missing.join(', ')}`
              : 'no observed rolling feature matches the complete bar window'
        }
        featureExclusions.push({ symbol, reason: 'not-ready', message })
      } else
        return yield* Result.fail(
          new IntradaySnapshotFailure({
            reason: 'not-ready',
            message: `Required rolling feature is unavailable for ${symbol}`,
            facts: {
              symbol,
              eventAt: request.rangeEndAt,
              requiredFeature: {
                definitionId: MarketFeatureDefinition.ObservedPriceWindow,
                definitionHash: rollingFeatureDefinitionHash,
                windowStartAt: request.rangeStartAt,
                windowEndAt: request.rangeEndAt,
              },
            },
          }),
        )
    }
    const bars: IntradayBar[] = []
    const quotes: IntradayQuote[] = []
    const trades: IntradayTrade[] = []
    for (const { value } of entries) {
      if ('open' in value) bars.push(value)
      if ('bidPrice' in value) quotes.push(value)
      if ('price' in value) trades.push(value)
    }
    bars.sort(compareRecords)
    quotes.sort(compareRecords)
    trades.sort(compareRecords)
    yield* validateSourceTopics(request, bars, quotes, trades)
    yield* validateIdentity(request, bars, request.rangeEndAt, false, undefined, marketFeatureClockSkewAllowanceMs)
    yield* validateIdentity(
      request,
      [...quotes, ...trades],
      marketCloseAt,
      true,
      undefined,
      marketFeatureClockSkewAllowanceMs,
    )
    yield* validateBarStructure(request, bars, marketFeatureClockSkewAllowanceMs)
    if (barPublications.length > 0) {
      yield* validateIdentity(
        request,
        barPublications.map((entry) => entry.value),
        request.rangeEndAt,
        false,
        undefined,
        marketFeatureClockSkewAllowanceMs,
      )
      yield* validateBarStructure(request, publicationBars, marketFeatureClockSkewAllowanceMs)
    }
    const availability = yield* candidateAvailability(
      request,
      publicationBars,
      quotes,
      trades,
      marketFeatureClockSkewAllowanceMs,
    )
    const exclusions = new Map(availability.exclusions.map((exclusion) => [exclusion.symbol, exclusion]))
    for (const exclusion of featureExclusions) {
      const current = exclusions.get(exclusion.symbol)
      if (current === undefined || (current.reason === 'not-ready' && missingRangeCompletionBars.has(exclusion.symbol)))
        exclusions.set(exclusion.symbol, exclusion)
    }
    const excluded = new Set(exclusions.keys())
    const technicalFeatures =
      request.candidateEvidencePolicy !== undefined
        ? technicalReceipts
        : technicalReceipts.filter((feature) => !excluded.has(feature.value.material.symbol))
    const technical =
      technicalTopic === undefined
        ? undefined
        : {
            topic: technicalTopic,
            features: technicalFeatures,
            unavailableSymbols: symbols.filter(
              (symbol) => !technicalFeatures.some((feature) => feature.value.material.symbol === symbol),
            ),
          }
    const taSignalSymbols =
      request.purpose === undefined && request.feed === 'iex'
        ? request.candidateEvidencePolicy === undefined
          ? symbols.filter((symbol) => !excluded.has(symbol))
          : symbols
        : []
    const webullRegularSession =
      source?.topics.webullBars !== undefined &&
      (request.purpose === undefined ||
        request.purpose === IntradaySnapshotPurpose.Liquidation ||
        request.purpose === IntradaySnapshotPurpose.EntryPricing) &&
      request.feed === 'iex' &&
      !isContinuousMarket(request.calendar)
        ? regularEquitySessions(request.calendar).find((session) => session.date === request.sessionDate)
        : undefined
    const webullMqttQuery =
      webullRegularSession === undefined
        ? undefined
        : {
            sessionOpenMs: Date.parse(webullRegularSession.openAt),
            sessionCloseMs: Date.parse(webullRegularSession.closeAt),
            maximumFreshAgeMs: request.maximumQuoteAgeMs,
          }
    return {
      request,
      symbols,
      entries,
      featureReceipts,
      barPublications,
      technical,
      taSignals:
        taSignalsTopic === undefined
          ? undefined
          : taSignalsSnapshotEvidence(
              state.taSignals.topic === taSignalsTopic
                ? state.taSignals
                : { ...state.taSignals, topic: taSignalsTopic },
              request,
              taSignalSymbols,
            ),
      webull:
        source?.topics.webullBars === undefined
          ? undefined
          : webullSnapshotEvidence(
              state.webull,
              request.candidateEvidencePolicy === undefined
                ? symbols.filter((symbol) => !excluded.has(symbol))
                : symbols,
              rangeEndMs,
              observedAtMs,
              webullMqttQuery,
            ),
      bars,
      quotes,
      trades,
      availability,
      exclusions,
      excluded,
    }
  })

export const diagnoseStreamingInputs = (state: LiveReadableProjection, query: IntradaySnapshotQuery) =>
  Result.map(selectStreamingInputs(state, query), (selected) => {
    const observedAtMs = Date.parse(query.observedAt)
    const candidates = (query.candidateSymbols ?? []).map((symbol) => {
      const bars = observedBarsAt(
        state,
        symbol,
        intradayInstantNanos(query.rangeStartAt),
        intradayInstantNanos(query.rangeEndAt),
        observedAtMs,
      )
      const quote = observedQuoteAt(state, symbol, observedAtMs)
      const exclusion = selected.exclusions.get(symbol)
      return {
        symbol,
        eligibility:
          exclusion === undefined
            ? { status: 'ELIGIBLE' as const }
            : { status: 'EXCLUDED' as const, reason: exclusion.reason, message: exclusion.message },
        window: {
          startAt: query.rangeStartAt,
          endAt: query.rangeEndAt,
          requiredBarCount: (Date.parse(query.rangeEndAt) - Date.parse(query.rangeStartAt)) / 60_000,
          observedBarCount: bars.length,
          missingBarAt: missingMinuteBars(
            bars.map((entry) => entry.value),
            query.rangeStartAt,
            query.rangeEndAt,
          ),
        },
        matchingFeature: selected.featureReceipts.find((entry) => entry.value.material.symbol === symbol) ?? null,
        quote:
          quote === undefined
            ? null
            : {
                eventAt: quote.value.eventAt,
                ageMs: observedAtMs - Date.parse(quote.value.eventAt),
                availableAtMs: quote.availableAtMs,
                sourceTopic: quote.value.sourceTopic,
                sourcePartition: quote.value.sourcePartition,
                sourceOffset: quote.value.sourceOffset,
              },
      }
    })
    return { observedAt: query.observedAt, candidates }
  })
