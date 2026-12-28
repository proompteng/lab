import { Data, Effect, Result, Stream } from 'effect'
import type { HttpClient } from 'effect/http'

import { OrderSide } from '@/src/execution/contracts'
import { currentEquityMarketProfile as market } from '@/src/jev/markets'
import { intradayInstantNanos as ns, millisecondsAsNanos } from '@/src/market-data/intraday/time'
import { quantityScale } from '@/src/quantity'
import { isUtcSourceTimestamp } from '@/src/schemas'
import { utcInstantFromEpochMillis } from '@/src/time'
import { priceNumberToMicros } from '@/src/strategy/execution-model/fixed-point'
import { decodeQuoteLine } from '@/tools/market-data/sip-vs-iex-shadow-core'
import { makeMarketArchiveReader } from '@/tools/market-data/verify-sip-vs-iex-shadow'
import { before } from '@/tools/reports/live-profitability/evidence'
import type { ClosedEpisode } from '@/tools/reports/live-profitability/live-profitability-audit-core'

export const gainTickMs = 3_000
export const gainMaxAgeMs = 2_000
const tickNs = millisecondsAsNanos(gainTickMs)
const maxAgeNs = millisecondsAsNanos(gainMaxAgeMs)
const sessionTicks = (390 * 60_000) / gainTickMs

export interface GainQuote {
  readonly entryId: string
  readonly tickAt: string
  readonly eventAt: string
  readonly ingestedAt: string
  readonly priceMicros: string
  readonly displayedShares: number
}

export class GainQuoteError extends Data.TaggedError('GainQuoteError')<{
  readonly reason: 'invalid-input' | 'limit' | 'archive' | 'decode' | 'timeout'
}> {}

// Freshness is shorter than one tick. Each quote can be used only at the first tick at or after
// its event. Pick the newest visible observation before checking its market or displayed size.
const query = `
SELECT provider,feed,delay_class,source_topic,universe_id,universe_symbol_hash,symbol,schema_version,
  concat(replaceOne(toString(best.1,'UTC'),' ','T'),'Z') AS event_at,
  concat(replaceOne(toString(best.2,'UTC'),' ','T'),'Z') AS ingested_at,
  best.3 AS bid_price,best.4 AS ask_price,best.5 AS bid_size,best.6 AS ask_size
FROM (
  SELECT provider,feed,delay_class,source_topic,universe_id,universe_symbol_hash,symbol,schema_version,
    intDiv(toUnixTimestamp64Nano(event_ts) + ${tickNs - 1n}, ${tickNs}) * ${tickNs} AS tick,
    argMax((event_ts,ingest_ts,bid_price,ask_price,bid_size,ask_size),
           (event_ts,source_partition,source_offset,ingest_ts)) AS best
  FROM signal.intraday_quotes_v1 FINAL
  WHERE symbol = {symbol:String} AND provider = 'alpaca' AND feed = 'iex'
    AND market_session = 'regular' AND delay_class = 'real_time_exchange_only'
    AND source_topic = {topic:String} AND schema_version = 1
    AND universe_id = {universe:String} AND universe_symbol_hash = {universeHash:String}
    AND event_ts > parseDateTime64BestEffort({start:String},9,'UTC')
    AND event_ts < parseDateTime64BestEffort({end:String},9,'UTC')
    AND tick < toUnixTimestamp64Nano(parseDateTime64BestEffort({end:String},9,'UTC'))
    AND toUnixTimestamp64Nano(ingest_ts) <= tick
  GROUP BY provider,feed,delay_class,source_topic,universe_id,universe_symbol_hash,symbol,schema_version,tick
)
ORDER BY tick LIMIT ${sessionTicks + 1} FORMAT JSONEachRow`

export const readGainQuotes = (
  episodes: readonly ClosedEpisode[],
): Effect.Effect<readonly GainQuote[], GainQuoteError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    // Validate and bound the entire batch before the first GET. Empty periods need no archive.
    if (episodes.length > 16) return yield* new GainQuoteError({ reason: 'limit' })
    const seen = new Set<string>()
    const windows = []
    let ticks = 0
    for (const { entry, entered, exited } of episodes) {
      if (
        seen.has(entry.id) ||
        !market.universe.includes(entry.symbol) ||
        entry.sleeve !== 'JEV_V59' ||
        entered.length === 0 ||
        exited.length === 0 ||
        [...entered, ...exited].some(
          (f) =>
            f.symbol !== entry.symbol || !isUtcSourceTimestamp(f.at) || !/^[1-9][0-9]{0,38}$/.test(f.quantityAtoms),
        )
      )
        return yield* new GainQuoteError({ reason: 'invalid-input' })
      seen.add(entry.id)
      const start = entered.reduce((a, b) => (before(a.at, b.at) ? b : a)).at
      const end = exited.reduce((a, b) => (before(a.at, b.at) ? a : b)).at
      const first = ns(start)
      const last = ns(end)
      const quantity = entered.reduce((n, fill) => n + BigInt(fill.quantityAtoms), 0n)
      if (
        start.slice(0, 10) !== end.slice(0, 10) ||
        first >= last ||
        entered.some((f) => f.side !== entry.side) ||
        exited.some((f) => f.side === entry.side) ||
        exited.reduce((n, f) => n + BigInt(f.quantityAtoms), 0n) !== quantity
      )
        return yield* new GainQuoteError({ reason: 'invalid-input' })
      const span = Number((last - 1n) / tickNs - first / tickNs)
      if (span === 0) continue
      ticks += span
      if (span > sessionTicks || ticks > sessionTicks * 4) return yield* new GainQuoteError({ reason: 'limit' })
      windows.push({ entry, start, end, first, last, quantity })
    }
    if (windows.length === 0) return []
    const get = yield* makeMarketArchiveReader('BAYN_GAIN_CLICKHOUSE')
    const samples: GainQuote[] = []
    for (const { entry, start, end, first, last, quantity } of windows) {
      const long = entry.side === OrderSide.Buy
      const response = yield* get('gain quotes', {
        query,
        param_symbol: entry.symbol,
        param_topic: market.sourceTopics.quotes,
        param_universe: market.universeId,
        param_universeHash: market.universeSymbolHash,
        param_start: start,
        param_end: end,
      })
      let previous = first
      let bytes = 0
      yield* response.stream.pipe(
        Stream.tap((chunk) =>
          (bytes += chunk.byteLength) > 4 * 1024 * 1024
            ? Effect.fail(new GainQuoteError({ reason: 'limit' }))
            : Effect.void,
        ),
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runForEachArray((lines) =>
          Effect.gen(function* () {
            for (const line of lines) {
              const decoded = decodeQuoteLine(line)
              if (Result.isFailure(decoded)) return yield* new GainQuoteError({ reason: 'decode' })
              const q = decoded.success
              const event = ns(q.event_at),
                ingest = ns(q.ingested_at)
              const tick = ((event + tickNs - 1n) / tickNs) * tickNs
              if (
                q.symbol !== entry.symbol ||
                q.feed !== market.feed ||
                q.universe_id !== market.universeId ||
                q.universe_symbol_hash !== market.universeSymbolHash ||
                event <= first ||
                tick <= previous ||
                tick >= last ||
                ingest > tick
              )
                return yield* new GainQuoteError({ reason: 'decode' })
              previous = tick
              const size = long ? q.bid_size : q.ask_size
              if (
                ingest < event ||
                tick - event > maxAgeNs ||
                q.bid_price <= 0 ||
                q.ask_price < q.bid_price ||
                q.ask_size <= 0 ||
                q.bid_size <= 0 ||
                !Number.isSafeInteger(size) ||
                BigInt(size) * quantityScale < quantity
              )
                continue
              const price = priceNumberToMicros(long ? q.bid_price : q.ask_price, 'exit', long ? 'DOWN' : 'UP')
              if (Result.isFailure(price) || price.success === 0n)
                return yield* new GainQuoteError({ reason: 'decode' })
              samples.push({
                entryId: entry.id,
                tickAt: utcInstantFromEpochMillis(Number(tick / 1_000_000n)),
                eventAt: q.event_at,
                ingestedAt: q.ingested_at,
                priceMicros: price.success.toString(),
                displayedShares: size,
              })
            }
          }),
        ),
      )
    }
    return samples
  }).pipe(
    Effect.scoped,
    Effect.timeout('10 seconds'),
    Effect.mapError((error) =>
      error instanceof GainQuoteError
        ? error
        : new GainQuoteError({ reason: error._tag === 'TimeoutError' ? 'timeout' : 'archive' }),
    ),
  )
