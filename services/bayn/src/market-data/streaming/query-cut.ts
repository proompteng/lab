import { Result } from 'effect'

import type { IntradayQuote, IntradaySnapshotFailure, IntradaySnapshotQuery, IntradayTrade } from '../intraday/model'
import type { LiveKafkaProjectionCut } from './kafka'
import { selectStreamingInputs } from './inputs'
import {
  topicPartitionKey,
  type ObservedBar,
  type ObservedFeature,
  type ObservedMarketValue,
  type StreamingProjection,
} from './projection'
import {
  attachPreselectedStreamingCut,
  observedFeatureMatchesReceipt,
  prepareStreamingSnapshotCut,
  type StreamingFeatureReceipt,
} from './snapshot'
import {
  emptyTaSignalsProjection,
  type ObservedTaSignal,
  type SymbolTaSignalWindows,
  type TaSignalsProjection,
  type TaSignalsSnapshotEvidence,
} from './ta-signals-projection'
import {
  selectWebullBars,
  type SymbolWebullMqttState,
  type WebullMqttSnapshotEvidence,
  type WebullProjection,
} from './webull-projection'

const compactWebullMqtt = (
  state: WebullProjection,
  mqttEvidence: WebullMqttSnapshotEvidence | undefined,
): ReadonlyMap<string, SymbolWebullMqttState> => {
  if (mqttEvidence === undefined) return new Map()
  const quoteIds = new Set(mqttEvidence.quotes.map((entry) => entry.captureId))
  const tickIds = new Set(mqttEvidence.ticks.map((entry) => entry.captureId))
  const bucketKeys = new Set(
    mqttEvidence.tradeBuckets.map((bucket) => `${bucket.symbol}:${bucket.sessionId}:${bucket.bucketStartMs}`),
  )
  const symbols = new Set([
    ...mqttEvidence.quotes.map((entry) => entry.symbol),
    ...mqttEvidence.ticks.map((entry) => entry.symbol),
    ...mqttEvidence.tradeBuckets.map((entry) => entry.symbol),
  ])
  const compacted = new Map<string, SymbolWebullMqttState>()
  for (const symbol of symbols) {
    const existing = state.mqtt.get(symbol)
    if (existing === undefined) continue
    const quotes = existing.quotes.filter((entry) => quoteIds.has(entry.captureId))
    const ticks = existing.ticks.filter((entry) => tickIds.has(entry.captureId))
    const buckets = existing.buckets.filter((entry) =>
      bucketKeys.has(`${entry.symbol}:${entry.sessionId}:${entry.bucketStartMs}`),
    )
    if (quotes.length > 0 || ticks.length > 0 || buckets.length > 0) {
      compacted.set(symbol, { quotes, ticks, buckets, recentCaptureIds: [] })
    }
  }
  return compacted
}

const compactTaSignals = (
  state: TaSignalsProjection,
  evidence: TaSignalsSnapshotEvidence | undefined,
): TaSignalsProjection => {
  // The worker rebuilds the same cut. Only the consumer needs ingestion hashes and rejection diagnostics.
  const compact = emptyTaSignalsProjection(evidence?.topic)
  if (evidence === undefined || evidence.records.length === 0) return compact
  const partitions = new Set(evidence.records.map((record) => topicPartitionKey(evidence.topic, record.partition)))
  const selected = new Map(evidence.records.map((record) => [record.sequence, record]))
  const keep = (entry: ObservedTaSignal) => {
    const record = selected.get(entry.sequence)
    return (
      record?.partition === entry.partition &&
      record.offset === entry.offset &&
      record.symbol === entry.value.symbol &&
      record.availableAtMs === entry.availableAtMs &&
      record.value === entry.rawValue
    )
  }
  const symbols = new Map<string, SymbolTaSignalWindows>()
  for (const [symbol, windows] of state.symbols) {
    const pt1s = windows.pt1s.filter(keep)
    const pt1m = windows.pt1m.filter(keep)
    if (pt1s.length > 0 || pt1m.length > 0) symbols.set(symbol, { pt1s, pt1m })
  }
  return {
    ...compact,
    symbols,
    conflictsByPartition: new Map([...state.conflictsByPartition].filter(([key]) => partitions.has(key))),
  }
}

const selectedFeatures = <A>(
  histories: ReadonlyMap<string, readonly ObservedFeature<A>[]>,
  receipts: readonly StreamingFeatureReceipt<A>[],
): ReadonlyMap<string, readonly ObservedFeature<A>[]> => {
  if (receipts.length === 0) return new Map()
  return new Map(
    [...histories].flatMap(([symbol, history]) => {
      const selected = history.filter((entry) =>
        receipts.some((receipt) => observedFeatureMatchesReceipt(entry, receipt)),
      )
      return selected.length === 0 ? [] : [[symbol, selected] as const]
    }),
  )
}

/** Preserve the original snapshot policy while transferring only query-owned inputs. */
export const compactStreamingProjection = (
  cut: LiveKafkaProjectionCut,
  query: IntradaySnapshotQuery,
): Result.Result<StreamingProjection, IntradaySnapshotFailure> =>
  Result.gen(function* () {
    const { request } = yield* prepareStreamingSnapshotCut(cut, query)
    const selected = yield* selectStreamingInputs(cut.projection, request)
    const state = cut.projection
    const bars = selected.entries.filter((entry): entry is ObservedBar => 'open' in entry.value)
    const quotes = selected.entries.filter(
      (entry): entry is ObservedMarketValue<IntradayQuote> => 'bidPrice' in entry.value,
    )
    const trades = selected.entries.filter(
      (entry): entry is ObservedMarketValue<IntradayTrade> => 'price' in entry.value,
    )
    const compacted: StreamingProjection = {
      ...state,
      bars: Map.groupBy(bars, (entry) => entry.value.symbol),
      quotes: new Map(quotes.map((entry) => [entry.value.symbol, entry])),
      trades: new Map(trades.map((entry) => [entry.value.symbol, entry])),
      quoteHistory: Map.groupBy(quotes, (entry) => entry.value.symbol),
      tradeHistory: Map.groupBy(trades, (entry) => entry.value.symbol),
      features: selectedFeatures(state.features, selected.featureReceipts),
      technicalFeatures: selectedFeatures(state.technicalFeatures, selected.technical?.features ?? []),
      featureArrival: null,
      technicalFeatureArrival: null,
      duplicateRecordHashes: new Map(),
      taSignals: compactTaSignals(state.taSignals, selected.taSignals),
      webull: {
        ...state.webull,
        bars: Map.groupBy(
          selectWebullBars(
            state.webull,
            selected.webull?.bars.map((bar) => bar.symbol) ?? [],
            Date.parse(request.rangeEndAt),
            Date.parse(request.observedAt),
          ),
          (entry) => entry.value.symbol,
        ),
        mqtt: compactWebullMqtt(state.webull, selected.webull?.mqtt),
        recentRecordHashes: new Map(),
      },
    }
    return attachPreselectedStreamingCut(compacted, request, selected)
  })
