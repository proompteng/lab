import { Result } from 'effect'

import type { IntradayQuote, IntradaySnapshotQuery, IntradayTrade } from '../intraday/model'
import type { KafkaProjectionCut } from './kafka'
import { selectStreamingInputs } from './inputs'
import type { ObservedBar, ObservedFeature, ObservedMarketValue } from './projection'
import { prepareStreamingSnapshotCut, type StreamingFeatureReceipt } from './snapshot'
import { type ObservedTaSignal, type TaSignalsSnapshotEvidence } from './ta-signals-projection'
import { selectWebullBars } from './webull-projection'

const selectedTaSignalSymbols = (
  symbols: ReadonlyMap<
    string,
    { readonly pt1s: readonly ObservedTaSignal[]; readonly pt1m: readonly ObservedTaSignal[] }
  >,
  evidence: TaSignalsSnapshotEvidence | undefined,
): ReadonlyMap<string, { readonly pt1s: readonly ObservedTaSignal[]; readonly pt1m: readonly ObservedTaSignal[] }> => {
  if (evidence === undefined || evidence.records.length === 0) return new Map()
  const keys = new Set(evidence.records.map((record) => `${record.partition}:${record.offset}:${record.sequence}`))
  const next = new Map<
    string,
    { readonly pt1s: readonly ObservedTaSignal[]; readonly pt1m: readonly ObservedTaSignal[] }
  >()
  for (const [symbol, windows] of symbols) {
    const pt1s = windows.pt1s.filter((entry) => keys.has(`${entry.partition}:${entry.offset}:${entry.sequence}`))
    const pt1m = windows.pt1m.filter((entry) => keys.has(`${entry.partition}:${entry.offset}:${entry.sequence}`))
    if (pt1s.length > 0 || pt1m.length > 0) next.set(symbol, { pt1s, pt1m })
  }
  return next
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

/** Preserve the original snapshot policy while transferring only query-owned inputs. */
export const compactStreamingProjection = (cut: KafkaProjectionCut, query: IntradaySnapshotQuery) =>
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
    return {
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
      taSignals: {
        ...state.taSignals,
        symbols: selectedTaSignalSymbols(state.taSignals.symbols, selected.taSignals),
      },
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
      },
    }
  })
