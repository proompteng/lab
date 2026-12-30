import { Result } from 'effect'

import {
  IntradaySnapshotPurpose,
  usesOptionalSpyBars,
  type IntradayQuote,
  type IntradaySnapshotFailure,
  type IntradaySnapshotQuery,
  type IntradayTrade,
} from '../intraday/model'
import { intradayInstantNanos, millisecondsAsNanos } from '../intraday/time'
import type { HftOfiProjection, HftOfiSymbolQuoteState, HftOfiSymbolTradeState } from './hft-ofi-buckets'
import { selectStreamingInputs } from './inputs'
import type { KafkaProjectionCut } from './kafka'
import {
  canonicalBarMinuteKey,
  topicPartitionKey,
  type ObservedBar,
  type ObservedFeature,
  type ObservedMarketValue,
  type StreamingProjection,
} from './projection'
import { prepareStreamingSnapshotCut, type StreamingFeatureReceipt } from './snapshot'
import {
  emptyTaSignalsProjection,
  type DiscardedTaSignalConflict,
  type ObservedTaSignal,
  type TaSignalConflict,
  type TaSignalsProjection,
  type TaSignalsSnapshotEvidence,
} from './ta-signals-projection'
import {
  emptyWebullProjection,
  selectWebullBars,
  type WebullProjection,
  type WebullSnapshotEvidence,
} from './webull-projection'

const topicOfKey = (key: string): string => {
  const index = key.lastIndexOf(':')
  return index === -1 ? key : key.slice(0, index)
}

const filterMapByKeys = <V>(source: ReadonlyMap<string, V>, keys: ReadonlySet<string>): ReadonlyMap<string, V> => {
  if (source.size === 0 || keys.size === 0) return new Map()
  const next = new Map<string, V>()
  for (const [key, value] of source) {
    if (keys.has(key)) next.set(key, value)
  }
  return next
}

const compactTaSignals = (
  state: TaSignalsProjection,
  evidence: TaSignalsSnapshotEvidence | undefined,
): TaSignalsProjection => {
  const base = emptyTaSignalsProjection(evidence?.topic)
  if (evidence === undefined || evidence.records.length === 0) return base
  const keys = new Set(evidence.records.map((record) => `${record.partition}:${record.offset}:${record.sequence}`))
  const symbols = new Map<
    string,
    { readonly pt1s: readonly ObservedTaSignal[]; readonly pt1m: readonly ObservedTaSignal[] }
  >()
  const minSequenceByPartition = new Map<string, number>()
  const recordMin = (entry: ObservedTaSignal) => {
    const key = topicPartitionKey(entry.topic, entry.partition)
    const prior = minSequenceByPartition.get(key)
    if (prior === undefined || entry.sequence < prior) minSequenceByPartition.set(key, entry.sequence)
  }
  for (const [symbol, windows] of state.symbols) {
    const pt1s = windows.pt1s.filter(
      (entry) => entry.topic === evidence.topic && keys.has(`${entry.partition}:${entry.offset}:${entry.sequence}`),
    )
    const pt1m = windows.pt1m.filter(
      (entry) => entry.topic === evidence.topic && keys.has(`${entry.partition}:${entry.offset}:${entry.sequence}`),
    )
    if (pt1s.length === 0 && pt1m.length === 0) continue
    for (const entry of pt1s) recordMin(entry)
    for (const entry of pt1m) recordMin(entry)
    symbols.set(symbol, { pt1s, pt1m })
  }
  if (symbols.size === 0) return base
  const conflictsByPartition = new Map<string, readonly TaSignalConflict[]>()
  const discardedConflictsByPartition = new Map<string, DiscardedTaSignalConflict>()
  for (const [key, minSequence] of minSequenceByPartition) {
    const conflicts = state.conflictsByPartition?.get(key)
    if (conflicts !== undefined) {
      const active = conflicts.filter((conflict) => conflict.sequence >= minSequence)
      if (active.length > 0) conflictsByPartition.set(key, active)
    }
    const discarded = state.discardedConflictsByPartition?.get(key)
    if (discarded !== undefined && discarded.sequence >= minSequence) {
      discardedConflictsByPartition.set(key, discarded)
    }
  }
  return {
    ...base,
    symbols,
    conflictsByPartition,
    discardedConflictsByPartition,
  }
}

const compactWebull = (
  state: WebullProjection,
  evidence: WebullSnapshotEvidence | undefined,
  rangeEndMs: number,
  observedAtMs: number,
): WebullProjection => {
  const base = emptyWebullProjection(evidence?.topic)
  if (evidence === undefined || evidence.bars.length === 0) return base
  const bars = selectWebullBars(
    state,
    evidence.bars.map((bar) => bar.symbol),
    rangeEndMs,
    observedAtMs,
  )
  if (bars.length === 0) return base
  let minSequence = Number.POSITIVE_INFINITY
  const selectedSymbols = new Set<string>()
  for (const bar of bars) {
    if (bar.delivery.sequence < minSequence) minSequence = bar.delivery.sequence
    selectedSymbols.add(bar.value.symbol)
  }
  const rejections = state.rejections.filter(
    (rejection) =>
      rejection.sequence >= minSequence &&
      (rejection.symbols === undefined || rejection.symbols.some((symbol) => selectedSymbols.has(symbol))),
  )
  return {
    ...base,
    bars: Map.groupBy(bars, (entry) => entry.value.symbol),
    rejections,
    discardedThroughSequence: 0,
  }
}

const compactHftOfi = (hftOfi: HftOfiProjection, request: IntradaySnapshotQuery): HftOfiProjection => {
  const empty: HftOfiProjection = {
    bucketDurationMs: hftOfi.bucketDurationMs,
    maxBucketsPerSymbol: hftOfi.maxBucketsPerSymbol,
    quotes: new Map(),
    trades: new Map(),
  }
  if (
    hftOfi.bucketDurationMs !== 5_000 ||
    (request.purpose !== undefined && request.purpose !== IntradaySnapshotPurpose.EntryPricing)
  ) {
    return empty
  }
  const evaluatedAtNanos = intradayInstantNanos(request.observedAt)
  const observedAtNanos = millisecondsAsNanos(Date.parse(request.observedAt))
  const cutoff = observedAtNanos < evaluatedAtNanos ? observedAtNanos : evaluatedAtNanos
  const bucketDurationNanos = millisecondsAsNanos(hftOfi.bucketDurationMs)
  const trailingMaxAgeNanos = millisecondsAsNanos(30_000)
  const readFlowSymbols =
    request.purpose === undefined && request.candidateSymbols !== undefined && request.candidateSymbols.length > 0
      ? new Set(request.candidateSymbols)
      : undefined
  const trailingSymbols = new Set(request.candidateSymbols ?? request.universe)

  const quotes = new Map<string, HftOfiSymbolQuoteState>()
  if (readFlowSymbols !== undefined) {
    for (const symbol of readFlowSymbols) {
      const symbolState = hftOfi.quotes.get(symbol)
      if (symbolState === undefined || symbolState.buckets.length === 0) continue
      const kept = []
      for (const bucket of symbolState.buckets) {
        if (BigInt(bucket.bucketStartNanos) + bucketDurationNanos > cutoff) break
        if (BigInt(bucket.flowAvailableAtNanos) > cutoff) continue
        kept.push(bucket)
      }
      if (kept.length > 0) quotes.set(symbol, { ...symbolState, buckets: kept })
    }
  }

  const trades = new Map<string, HftOfiSymbolTradeState>()
  for (const symbol of trailingSymbols) {
    const symbolState = hftOfi.trades.get(symbol)
    if (symbolState === undefined || symbolState.buckets.length === 0) continue
    let trailingWinner: HftOfiSymbolTradeState['buckets'][number] | undefined
    for (let index = symbolState.buckets.length - 1; index >= 0; index -= 1) {
      const bucket = symbolState.buckets[index]!
      const bucketEndNanos = BigInt(bucket.bucketStartNanos) + bucketDurationNanos
      if (bucketEndNanos > cutoff) continue
      if (evaluatedAtNanos - bucketEndNanos > trailingMaxAgeNanos) break
      if (millisecondsAsNanos(bucket.maxAvailableAtMs) > cutoff) continue
      if (bucket.tradeCount < 1) continue
      trailingWinner = bucket
      break
    }
    if (readFlowSymbols?.has(symbol) === true) {
      const kept = []
      for (const bucket of symbolState.buckets) {
        if (BigInt(bucket.bucketStartNanos) + bucketDurationNanos > cutoff) break
        if (bucket === trailingWinner || BigInt(bucket.flowAvailableAtNanos) <= cutoff) kept.push(bucket)
      }
      if (kept.length > 0) trades.set(symbol, { ...symbolState, buckets: kept })
    } else if (trailingWinner !== undefined) {
      trades.set(symbol, { ...symbolState, buckets: [trailingWinner] })
    }
  }

  return {
    bucketDurationMs: hftOfi.bucketDurationMs,
    maxBucketsPerSymbol: hftOfi.maxBucketsPerSymbol,
    quotes,
    trades,
  }
}

const selectedFeatures = <A>(
  histories: ReadonlyMap<string, readonly ObservedFeature<A>[]>,
  receipts: readonly StreamingFeatureReceipt<A>[],
): ReadonlyMap<string, readonly ObservedFeature<A>[]> => {
  if (receipts.length === 0) return new Map()
  const values = new Set(receipts.map((receipt) => receipt.value))
  return new Map(
    [...histories].flatMap(([symbol, history]) => {
      const selected = history.filter((entry) => values.has(entry.value))
      return selected.length === 0 ? [] : [[symbol, selected] as const]
    }),
  )
}

/** Preserve the original snapshot policy while transferring only minimal query-owned cut state. */
export const compactStreamingCut = <C extends KafkaProjectionCut>(
  cut: C,
  query: IntradaySnapshotQuery,
): Result.Result<C, IntradaySnapshotFailure> =>
  Result.gen(function* () {
    const { request, sourceBootstrap, sourcePositions } = yield* prepareStreamingSnapshotCut(cut, query)
    const selected = yield* selectStreamingInputs(cut.projection, request)
    const state = cut.projection
    const source = state.sources.get(request.universeId)!
    const rangeStartMs = Date.parse(request.rangeStartAt)
    const rangeEndMs = Date.parse(request.rangeEndAt)
    const observedAtMs = Date.parse(request.observedAt)
    const bars = selected.entries.filter((entry): entry is ObservedBar => 'open' in entry.value)
    const quotes = selected.entries.filter(
      (entry): entry is ObservedMarketValue<IntradayQuote> => 'bidPrice' in entry.value,
    )
    const trades = selected.entries.filter(
      (entry): entry is ObservedMarketValue<IntradayTrade> => 'price' in entry.value,
    )
    const technicalReceipts = selected.technical?.features ?? []
    const technicalFeatures = selectedFeatures(state.technicalFeatures, technicalReceipts)
    const minTechnicalSequence =
      technicalReceipts.length === 0 ? undefined : Math.min(...technicalReceipts.map((receipt) => receipt.sequence))

    const liquidation = request.purpose === IntradaySnapshotPurpose.Liquidation
    const readsBars = !liquidation && request.purpose !== IntradaySnapshotPurpose.EntryPricing
    const readsTrades = request.purpose === undefined || request.purpose === IntradaySnapshotPurpose.EntryPricing
    const symbolSet = new Set(selected.symbols)
    const tickSymbols = new Set(
      selected.symbols.filter((symbol) => !(readsBars && usesOptionalSpyBars(request, symbol))),
    )
    const startKey = readsBars ? canonicalBarMinuteKey(request.rangeStartAt) : ''
    const endKey = readsBars ? canonicalBarMinuteKey(request.rangeEndAt) : ''
    const minimumBarRevisionObservationMs = new Map<string, ReadonlyMap<string, number>>()
    if (readsBars) {
      for (const symbol of symbolSet) {
        const revisions = state.minimumBarRevisionObservationMs.get(symbol)
        if (revisions === undefined) continue
        const kept = new Map<string, number>()
        for (const [minuteKey, floor] of revisions) {
          if (minuteKey >= startKey && minuteKey < endKey) kept.set(minuteKey, floor)
        }
        if (kept.size > 0) minimumBarRevisionObservationMs.set(symbol, kept)
      }
    }

    const discardedRejectionTopics = new Set(liquidation ? [request.sourceTopics.quotes] : Object.values(source.topics))
    const discardedRejectionsThroughMs = new Map<string, number>()
    for (const [key, throughMs] of state.discardedRejectionsThroughMs) {
      if (discardedRejectionTopics.has(topicOfKey(key))) discardedRejectionsThroughMs.set(key, throughMs)
    }

    const rejectionTopics = new Set<string>(
      liquidation ? [request.sourceTopics.quotes] : Object.values(request.sourceTopics),
    )
    if (!liquidation) {
      if (source.topics.features !== undefined) rejectionTopics.add(source.topics.features)
      for (const receipt of selected.featureReceipts) rejectionTopics.add(receipt.topic)
      for (const history of state.features.values()) {
        for (const entry of history) {
          if (request.universe.includes(entry.value.material.symbol)) rejectionTopics.add(entry.topic)
        }
      }
    }
    const rejections = new Map<
      string,
      readonly { readonly availableAtMs: number; readonly offset: string; readonly reason: string }[]
    >()
    for (const [key, history] of state.rejections) {
      if (!rejectionTopics.has(topicOfKey(key))) continue
      const kept = history.filter((entry) => entry.availableAtMs >= rangeStartMs)
      if (kept.length > 0) rejections.set(key, kept)
    }

    const projection: StreamingProjection = {
      webull: compactWebull(state.webull, selected.webull, rangeEndMs, observedAtMs),
      taSignals: compactTaSignals(state.taSignals, selected.taSignals),
      hftOfi: compactHftOfi(state.hftOfi, request),
      availabilityMode: state.availabilityMode,
      epoch: state.epoch,
      sequence: state.sequence,
      sources: new Map([[request.universeId, source]]),
      offsets: new Map(),
      lastUnretainedBarSequence: 0,
      bars: Map.groupBy(bars, (entry) => entry.value.symbol),
      quotes: new Map(quotes.map((entry) => [entry.value.symbol, entry])),
      trades: new Map(trades.map((entry) => [entry.value.symbol, entry])),
      quoteHistory: Map.groupBy(quotes, (entry) => entry.value.symbol),
      tradeHistory: Map.groupBy(trades, (entry) => entry.value.symbol),
      minimumObservationMs: state.minimumObservationMs,
      fullBarWindowStarts: readsBars ? filterMapByKeys(state.fullBarWindowStarts, symbolSet) : new Map(),
      minimumQuoteObservationMs: filterMapByKeys(state.minimumQuoteObservationMs, tickSymbols),
      minimumTradeObservationMs: readsTrades
        ? filterMapByKeys(state.minimumTradeObservationMs, tickSymbols)
        : new Map(),
      minimumBarRevisionObservationMs,
      features: selectedFeatures(state.features, selected.featureReceipts),
      featureArrival: null,
      ...(technicalFeatures.size > 0 && state.technicalTopic !== undefined
        ? { technicalTopic: state.technicalTopic }
        : {}),
      technicalFeatures,
      technicalFeatureArrival: null,
      technicalRejections:
        minTechnicalSequence === undefined
          ? []
          : state.technicalRejections.filter((rejection) => rejection.sequence >= minTechnicalSequence),
      technicalRejectionsDiscardedThrough:
        technicalFeatures.size === 0 ? null : state.technicalRejectionsDiscardedThrough,
      discardedRejectionsThroughMs,
      duplicateRecordHashes: new Map(),
      rejections,
    }
    return {
      ...cut,
      bootstrap: sourceBootstrap,
      positions: sourcePositions,
      projection,
    }
  })

/** Preserve the original snapshot policy while transferring only query-owned projection inputs. */
export const compactStreamingProjection = (cut: KafkaProjectionCut, query: IntradaySnapshotQuery) =>
  Result.map(compactStreamingCut(cut, query), (compacted) => compacted.projection)
