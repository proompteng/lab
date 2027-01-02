import { PgClient } from '@effect/sql-pg'
import { Effect, Result, Schema, Stream } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { readNativeArrivalEpoch } from '../db/native-arrival-postgres'
import { resolveNativeArrivalChunks, type NativeArrivalArchiveError } from '../db/native-arrival-archive'
import {
  decodeNativeArrivalChunk,
  type NativeArrival,
  type NativeArrivalChunk,
  type NativeArrivalEpoch,
} from '../market-data/streaming/native-arrival'
import { verifyOriginalMarketArrivalPayload } from '../market-data/streaming/historical'
import { CaptureDisposition, restoreKafkaTransportTimestamp } from '../market-data/streaming/transport-evidence'
import { decodeRawMarketRecord, marketSourceForTopic, RawMarketEventKind } from '../market-data/streaming/raw-events'
import { compareCurrentMarketRecord, type ObservedMarketValue } from '../market-data/streaming/projection'
import type { IntradayQuote } from '../market-data/intraday/model'
import { replayQuoteRejection } from '../intraday-replay/broker-execution-evidence'
import type { JevMarketProfile } from '../jev/markets'
import { priceNumberToMicros } from '../strategy/execution-model/fixed-point'
import { quantityFromNumber } from '../quantity'
import { Sha256Schema } from '../schemas'
import type { SystemRegistration } from './policy'
import { SystemAssessmentError } from './economics'

type QuoteObservation = Omit<ObservedMarketValue<IntradayQuote>, 'recordHash'> & {
  readonly source: { readonly epoch: NativeArrivalEpoch; readonly chunk: string; readonly arrival: NativeArrival }
}
type ValuationQuote = ObservedMarketValue<IntradayQuote> & {
  readonly source: QuoteObservation['source'] & {
    readonly frontier: { readonly chunk: string; readonly availableAtMs: number; readonly consumerSequence: number }
  }
}

export const executableValuationQuote = (
  quote: ObservedMarketValue<IntradayQuote> | undefined,
  symbol: string,
  at: string,
  maximumQuoteAgeMs: number,
  market: JevMarketProfile | undefined,
  quantityAtoms: string,
) => {
  const short = BigInt(quantityAtoms) < 0n
  if (
    market === undefined ||
    !market.universe.some((member) => member === symbol) ||
    BigInt(quantityAtoms) === 0n ||
    (short && symbol.includes('/')) ||
    quote === undefined ||
    quote.value.universeId !== market.universeId ||
    quote.value.universeSymbolHash !== market.universeSymbolHash ||
    quote.value.sourceTopic !== market.sourceTopics.quotes ||
    replayQuoteRejection(quote, symbol, Date.parse(at), { ...market, maximumQuoteAgeMs }) !== null
  )
    return null
  const price = priceNumberToMicros(
    short ? quote.value.askPrice : quote.value.bidPrice,
    'valuation.liquidation',
    short ? 'UP' : 'DOWN',
  )
  const size = quantityFromNumber(short ? quote.value.askSize : quote.value.bidSize)
  if (Result.isFailure(price) || Result.isFailure(size) || price.success <= 0n || size.success <= 0n) return null
  return short
    ? { askPriceMicros: price.success.toString(), quoteSourceHash: quote.recordHash }
    : { bidPriceMicros: price.success.toString(), quoteSourceHash: quote.recordHash }
}

const readEpochQuotes = (
  epoch: NativeArrivalEpoch,
  chunks: Stream.Stream<NativeArrivalChunk, NativeArrivalArchiveError>,
  instants: readonly { readonly at: string; readonly ms: number; readonly symbols: ReadonlySet<string> }[],
) =>
  Effect.gen(function* () {
    const selected = new Map<string, Map<string, ValuationQuote>>()
    const current = new Map<string, QuoteObservation>()
    let nextInstant = 0
    let ordinal = -1
    let previousHash: string | null = null
    let previousSequence = 0
    let previousAvailableAtMs = 0
    const retainBefore = (frontier: ValuationQuote['source']['frontier']) =>
      Effect.gen(function* () {
        while (nextInstant < instants.length) {
          const instant = instants[nextInstant]
          if (instant === undefined || instant.ms >= frontier.availableAtMs) break
          const { at } = instant
          const quotes = new Map<string, ValuationQuote>()
          for (const [symbol, quote] of current) {
            if (!instant.symbols.has(symbol)) continue
            const source = { ...quote.source, frontier }
            quotes.set(symbol, {
              ...quote,
              source,
              recordHash: yield* Effect.fromResult(canonicalHashV1Result(source)),
            })
          }
          selected.set(at, quotes)
          nextInstant++
        }
      })
    yield* chunks.pipe(
      Stream.runForEach((chunk) =>
        Effect.gen(function* () {
          if (nextInstant === instants.length) return
          if (
            chunk.header.ordinal !== ordinal + 1 ||
            chunk.header.previousHash !== previousHash ||
            chunk.header.firstConsumerSequence !== previousSequence + 1 ||
            chunk.header.firstAvailableAtMs < previousAvailableAtMs
          )
            return yield* new SystemAssessmentError({
              message: 'Valuation quote journal has an incomplete prefix',
            })
          const records = yield* Effect.fromResult(decodeNativeArrivalChunk(chunk, epoch))
          for (const arrival of records) {
            const next = instants[nextInstant]
            if (next !== undefined && next.ms < arrival.availableAtMs)
              yield* retainBefore({
                chunk: chunk.contentHash,
                availableAtMs: arrival.availableAtMs,
                consumerSequence: arrival.receipt.consumerSequence,
              })
            if (nextInstant === instants.length) break
            if (arrival.receipt.disposition !== CaptureDisposition.Accepted) continue
            const source = marketSourceForTopic(epoch.sources, arrival.record.topic)
            if (source === undefined || arrival.record.topic !== source.topics.quotes) continue
            const verified = verifyOriginalMarketArrivalPayload(arrival, source)
            if (verified === undefined)
              return yield* new SystemAssessmentError({
                message: 'Valuation quote arrival payload failed verification',
              })
            const timestampMs = restoreKafkaTransportTimestamp(arrival.originalTransport)
            const event = yield* Effect.fromResult(
              decodeRawMarketRecord(
                {
                  ...arrival.record,
                  value: verified.value,
                  ...(timestampMs === undefined ? {} : { timestampMs }),
                },
                source,
              ),
            )
            if (event.kind !== RawMarketEventKind.Quote) continue
            const previous = current.get(event.value.symbol)
            if (previous !== undefined && compareCurrentMarketRecord(event.value, previous.value) <= 0) continue
            const provenance = { epoch, chunk: chunk.contentHash, arrival }
            current.set(event.value.symbol, {
              source: provenance,
              value: event.value,
              availableAtMs: arrival.availableAtMs,
              sequence: arrival.receipt.consumerSequence,
            })
          }
          ordinal = chunk.header.ordinal
          previousHash = chunk.contentHash
          previousSequence = chunk.header.lastConsumerSequence
          previousAvailableAtMs = chunk.header.lastAvailableAtMs
        }),
      ),
    )
    // An incomplete capture cannot establish a mark beyond its last observed frontier.
    return selected
  })

/** Consume mutable journals inside the account snapshot. Verify pinned archives after releasing PostgreSQL. */
export const acquireValuationQuotes = (
  definition: SystemRegistration['policies'][number],
  requests: readonly { readonly at: string; readonly symbols: readonly string[] }[],
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const symbolsAt = new Map<string, Set<string>>()
    for (const request of requests)
      symbolsAt.set(request.at, new Set([...(symbolsAt.get(request.at) ?? []), ...request.symbols]))
    const instants = [...symbolsAt]
      .map(([at, symbols]) => ({ at, symbols, ms: Date.parse(at) }))
      .sort((a, b) => a.ms - b.ms)
    const lastMark = instants.at(-1)
    if (lastMark === undefined) return { verify: Effect.succeed(new Map<string, Map<string, ValuationQuote>>()) }
    const epochs = yield* Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ captureId: Sha256Schema })))(
      yield* sql`SELECT capture_id AS "captureId" FROM native_arrival_epochs
      WHERE payload::jsonb #>> '{build,sourceRevision}' = ${definition.sourceRevision}
        AND payload::jsonb #>> '{build,imageDigest}' = ${`sha256:${definition.imageDigest}`}
        AND payload::jsonb #>> '{build,strategyBehaviorHash}' = ${definition.strategyHash}
        AND payload::jsonb #>> '{build,strategyParameterHash}' = ${definition.parametersHash}
      ORDER BY capture_id`,
    )
    const snapshots = yield* Effect.forEach(epochs, ({ captureId }) =>
      Effect.gen(function* () {
        const epoch = yield* readNativeArrivalEpoch(sql, captureId)
        const { storage, chunks } = yield* resolveNativeArrivalChunks(sql, epoch, { afterMs: lastMark.ms })
        const read = readEpochQuotes(epoch, chunks, instants)
        return { verify: storage === 'archive' ? read : Effect.succeed(yield* read) }
      }),
    )
    return {
      verify: Effect.gen(function* () {
        // Merge in capture ID order so tied records and provenance retain the original snapshot order.
        const merged = new Map<string, Map<string, ValuationQuote>>()
        for (const snapshot of snapshots) {
          for (const [at, quotes] of yield* snapshot.verify) {
            const retained = merged.get(at) ?? new Map<string, ValuationQuote>()
            for (const [symbol, quote] of quotes) {
              const previous = retained.get(symbol)
              if (previous === undefined || compareCurrentMarketRecord(quote.value, previous.value) > 0)
                retained.set(symbol, quote)
            }
            merged.set(at, retained)
          }
        }
        return merged
      }),
    }
  })
