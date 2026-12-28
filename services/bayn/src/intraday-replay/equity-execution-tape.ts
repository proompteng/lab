import { NodeStream } from '@effect/platform-node'
import { createHash } from 'node:crypto'
import { createGunzip } from 'node:zlib'
import { Data, Effect, Result, Schema, Stream } from 'effect'
import { OrderSide } from '../execution/contracts'
import { equityClockSession } from '../equity-hours'
import { canonicalHashV1Result } from '../hash'
import type { IntradayQuote } from '../market-data/intraday/model'
import { intradayInstantNanos } from '../market-data/intraday/time'
import type { ObservedMarketValue, ObservedQuoteSource } from '../market-data/streaming/projection'
import {
  Sha256Schema,
  SymbolSchema,
  UtcInstantSchema,
  UtcSourceTimestampSchema,
  isUtcSourceTimestamp,
  strictParseOptions,
} from '../schemas'
import { replayQuoteRejection } from './broker-execution-evidence'

export const sipExecutionFeed = {
  feed: 'sip',
  delayClass: 'real_time_consolidated',
} as const

export const EquityExecutionTapeReferenceSchema = Schema.Struct({
  sha256: Sha256Schema,
  startAt: UtcInstantSchema,
  endAt: UtcInstantSchema,
})
export type EquityExecutionTapeReference = typeof EquityExecutionTapeReferenceSchema.Type

const PositivePrice = Schema.Finite.check(Schema.isGreaterThan(0))
const Size = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
const MarketEvent = {
  symbol: SymbolSchema,
  at: UtcSourceTimestampSchema,
}
const TapeHeaderSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.historical-sip-execution-tape.v2'),
  startAt: UtcInstantSchema,
  endAt: UtcInstantSchema,
})
const TapeEventSchema = Schema.Union([
  Schema.Struct({
    ...MarketEvent,
    kind: Schema.Literal('quote'),
    bid: Size,
    ask: Size,
    bidSize: Size,
    askSize: Size,
  }),
  Schema.Struct({ ...MarketEvent, kind: Schema.Literal('trade'), price: PositivePrice }),
])
const decodeHeader = Schema.decodeUnknownEffect(Schema.fromJsonString(TapeHeaderSchema), strictParseOptions)
const decodeEvent = Schema.decodeUnknownEffect(Schema.fromJsonString(TapeEventSchema), strictParseOptions)

const tapeSymbolPattern = /^(?!(?:BTCUSD|ETHUSD|SOLUSD)$)(?:[A-Z][A-Z0-9.-]{0,15}|(?:BTC|ETH|SOL)\/USD)$/
const tryFastParseTapeEvent = (line: string): typeof TapeEventSchema.Type | undefined => {
  let json: unknown
  try {
    json = JSON.parse(line)
  } catch {
    return undefined
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return undefined
  const proto = Object.getPrototypeOf(json)
  if (proto !== Object.prototype && proto !== null) return undefined
  const obj = json as Record<string, unknown>
  const kind = obj['kind']
  const symbol = obj['symbol']
  const at = obj['at']
  if (typeof symbol !== 'string' || !tapeSymbolPattern.test(symbol)) return undefined
  if (typeof at !== 'string' || !isUtcSourceTimestamp(at)) return undefined
  if (kind === 'quote') {
    if (Object.keys(obj).length !== 7) return undefined
    const bid = obj['bid']
    const ask = obj['ask']
    const bidSize = obj['bidSize']
    const askSize = obj['askSize']
    if (
      typeof bid !== 'number' ||
      !Number.isFinite(bid) ||
      bid < 0 ||
      typeof ask !== 'number' ||
      !Number.isFinite(ask) ||
      ask < 0 ||
      typeof bidSize !== 'number' ||
      !Number.isFinite(bidSize) ||
      bidSize < 0 ||
      typeof askSize !== 'number' ||
      !Number.isFinite(askSize) ||
      askSize < 0
    )
      return undefined
    return obj as typeof TapeEventSchema.Type
  }
  if (kind === 'trade') {
    if (Object.keys(obj).length !== 4) return undefined
    const price = obj['price']
    if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) return undefined
    return obj as typeof TapeEventSchema.Type
  }
  return undefined
}

export class EquityExecutionTapeFailure extends Data.TaggedError('EquityExecutionTapeFailure')<{
  readonly message: string
  readonly cause?: unknown
}> {}

type Quote = ObservedMarketValue<IntradayQuote>
type Entry =
  | { readonly kind: 'quote'; readonly atMs: number; readonly quote: Quote }
  | {
      readonly kind: 'trade'
      readonly atMs: number
      readonly symbol: string
      readonly price: number
      readonly quote: Quote | undefined
    }

const topic = 'bayn.research.alpaca-sip.quotes.v1'

const blockSize = 65_536
const sessions = [null, 'pre', 'regular', 'post'] as const
const newBlock = () => ({
  secondsMs: new Float64Array(blockSize),
  fractionNanos: new Uint32Array(blockSize),
  precision: new Uint8Array(blockSize),
  symbol: new Uint32Array(blockSize),
  session: new Uint8Array(blockSize),
  precedingQuote: new Uint32Array(blockSize),
  price: new Float64Array(blockSize),
  ask: new Float64Array(blockSize),
  bidSize: new Float64Array(blockSize),
  askSize: new Float64Array(blockSize),
})

type TapeScope = {
  readonly universeId: string
  readonly universeSymbolHash: string
  readonly symbols: readonly string[]
}

const maxLineBytes = 4096

/** Verify the compressed tape before exposing it. Compact rows preserve ordinal lookup for checkpoint verification. */
const readVerifiedEquityExecutionTape = <E, R>(
  compressed: Stream.Stream<Uint8Array, E, R>,
  pin:
    | { readonly sha256: string; readonly startAt: string; readonly endAt: string }
    | { readonly sha256: string; readonly startAt?: undefined; readonly endAt?: undefined },
  universe: TapeScope,
) =>
  Effect.gen(function* () {
    yield* Schema.decodeUnknownEffect(Sha256Schema)(pin.sha256)
    let resolvedStartAt = pin.startAt
    let resolvedEndAt = pin.endAt
    let startNs = resolvedStartAt === undefined ? 0n : intradayInstantNanos(resolvedStartAt)
    let endNs = resolvedEndAt === undefined ? 0n : intradayInstantNanos(resolvedEndAt)
    if (resolvedStartAt !== undefined && resolvedEndAt !== undefined && startNs >= endNs)
      return yield* new EquityExecutionTapeFailure({ message: 'Equity execution tape interval differs' })

    const symbols = [...universe.symbols].sort()
    const symbolIds = new Map(symbols.map((symbol, index) => [symbol, index]))
    const quoteIndices = symbols.map((): number[] => [])
    const latest: ({ readonly index: number; readonly ns: bigint } | undefined)[] = []
    const blocks: ReturnType<typeof newBlock>[] = []
    const digest = createHash('sha256')
    let headerSeen = false
    let count = 0
    let previousNs = startNs
    let lineBytes = 0
    let quoteMinute: number | undefined
    let quoteSession: ReturnType<typeof equityClockSession> = null

    const decoder = new TextDecoder('utf-8')
    let remainder = ''

    const appendEvent = (event: typeof TapeEventSchema.Type): EquityExecutionTapeFailure | null => {
      const symbol = symbolIds.get(event.symbol)
      const ns = intradayInstantNanos(event.at)
      if (symbol === undefined || ns < previousNs || ns > endNs)
        return new EquityExecutionTapeFailure({ message: 'Equity execution tape order or scope differs' })
      if (count === 0xffff_ffff)
        return new EquityExecutionTapeFailure({ message: 'Equity execution tape exceeds its ordinal range' })

      const slot = count % blockSize
      if (slot === 0) blocks.push(newBlock())
      const block = blocks.at(-1)
      if (block === undefined) return new EquityExecutionTapeFailure({ message: 'Missing equity execution tape block' })
      const fraction = Number(((ns % 1_000_000_000n) + 1_000_000_000n) % 1_000_000_000n)
      const secondsMs = Number((ns - BigInt(fraction)) / 1_000_000n)
      block.secondsMs[slot] = secondsMs
      block.fractionNanos[slot] = fraction
      block.precision[slot] = Math.max(0, event.at.length - 21)
      block.symbol[slot] = symbol
      previousNs = ns

      if (event.kind === 'quote') {
        // The exchange session classifier uses only the wall-clock hour and minute.
        const minute = Math.floor(secondsMs / 60_000)
        if (minute !== quoteMinute) {
          quoteMinute = minute
          quoteSession = equityClockSession(event.at)
        }
        const indices = quoteIndices[symbol]
        if (quoteSession === null || indices === undefined)
          return new EquityExecutionTapeFailure({
            message: 'Equity execution tape quote is outside the SIP session',
          })
        block.session[slot] = sessions.indexOf(quoteSession)
        block.price[slot] = event.bid
        block.ask[slot] = event.ask
        block.bidSize[slot] = event.bidSize
        block.askSize[slot] = event.askSize
        indices.push(count)
        latest[symbol] = { index: count, ns }
      } else {
        const preceding = latest[symbol]
        if (preceding !== undefined && preceding.ns < ns) block.precedingQuote[slot] = preceding.index + 1
        block.price[slot] = event.price
      }
      count++
      return null
    }

    const processLine = (line: string): Effect.Effect<void, EquityExecutionTapeFailure | Error> =>
      Effect.gen(function* () {
        if (!headerSeen) {
          const header = yield* decodeHeader(line)
          if (resolvedStartAt !== undefined && resolvedEndAt !== undefined) {
            if (header.startAt !== resolvedStartAt || header.endAt !== resolvedEndAt)
              return yield* new EquityExecutionTapeFailure({ message: 'Equity execution tape interval differs' })
          } else {
            const headerStartNs = intradayInstantNanos(header.startAt)
            const headerEndNs = intradayInstantNanos(header.endAt)
            if (headerStartNs >= headerEndNs)
              return yield* new EquityExecutionTapeFailure({ message: 'Equity execution tape interval differs' })
            resolvedStartAt = header.startAt
            resolvedEndAt = header.endAt
            startNs = headerStartNs
            endNs = headerEndNs
            previousNs = headerStartNs
          }
          headerSeen = true
          return
        }

        const fast = tryFastParseTapeEvent(line)
        const event = fast !== undefined ? fast : yield* decodeEvent(line)
        const err = appendEvent(event)
        if (err !== null) return yield* err
      })

    const processLines = (lines: readonly string[]) =>
      Effect.gen(function* () {
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]!
          if (!headerSeen) {
            yield* processLine(line)
            continue
          }
          const event = tryFastParseTapeEvent(line)
          if (event === undefined) {
            yield* processLine(line)
            continue
          }
          const err = appendEvent(event)
          if (err !== null) return yield* err
        }
      })

    const tapeChunks = compressed.pipe(
      Stream.tap((bytes) => Effect.sync(() => digest.update(bytes))),
      NodeStream.pipeThroughDuplex({
        evaluate: () => createGunzip(),
        onError: (cause) =>
          new EquityExecutionTapeFailure({ message: 'Invalid compressed equity execution tape', cause }),
      }),
    )

    yield* Stream.runForEach(tapeChunks, (bytes) => {
      let start = 0
      for (let newline = bytes.indexOf(10); newline !== -1; newline = bytes.indexOf(10, start)) {
        if (lineBytes + newline - start > maxLineBytes)
          return Effect.fail(
            new EquityExecutionTapeFailure({ message: 'Equity execution tape row exceeds 4096 bytes' }),
          )
        lineBytes = 0
        start = newline + 1
      }
      lineBytes += bytes.length - start
      if (lineBytes > maxLineBytes)
        return Effect.fail(new EquityExecutionTapeFailure({ message: 'Equity execution tape row exceeds 4096 bytes' }))
      const combined =
        remainder.length === 0
          ? decoder.decode(bytes, { stream: true })
          : remainder + decoder.decode(bytes, { stream: true })
      const lines: string[] = []
      let lStart = 0
      for (let idx = combined.indexOf('\n'); idx !== -1; idx = combined.indexOf('\n', lStart)) {
        const end = idx > lStart && combined.charCodeAt(idx - 1) === 13 ? idx - 1 : idx
        lines.push(combined.slice(lStart, end))
        lStart = idx + 1
      }
      remainder = combined.slice(lStart)
      return lines.length === 0 ? Effect.void : processLines(lines)
    })
    const tail = remainder + decoder.decode()
    if (tail.length > 0) {
      yield* processLine(tail.endsWith('\r') ? tail.slice(0, -1) : tail)
    }
    if (digest.digest('hex') !== pin.sha256)
      return yield* new EquityExecutionTapeFailure({ message: 'Equity execution tape digest differs' })
    if (
      !headerSeen ||
      resolvedStartAt === undefined ||
      resolvedEndAt === undefined ||
      count === 0 ||
      quoteIndices.some((indices) => indices.length === 0)
    )
      return yield* new EquityExecutionTapeFailure({ message: 'Equity execution tape has missing symbol quotes' })

    const blockAt = (index: number) =>
      Number.isInteger(index) && index >= 0 && index < count ? blocks[Math.floor(index / blockSize)] : undefined
    const timeAt = (index: number) => {
      const block = blockAt(index)
      const slot = index % blockSize
      if (block === undefined) return
      return (block.secondsMs[slot] ?? 0) + Math.ceil((block.fractionNanos[slot] ?? 0) / 1_000_000)
    }
    const cached: ({ readonly index: number; readonly quote: Quote } | undefined)[] = []
    const quoteByIndex = (index: number): Quote | undefined => {
      const block = blockAt(index)
      const slot = index % blockSize
      if (block === undefined) return
      const marketSession = sessions[block.session[slot] ?? 0]
      const symbolId = block.symbol[slot]
      const symbol = symbolId === undefined ? undefined : symbols[symbolId]
      if (marketSession == null || symbolId === undefined || symbol === undefined) return
      const known = cached[symbolId]
      if (known?.index === index) return known.quote
      const secondsMs = block.secondsMs[slot] ?? 0
      const fractionNanos = block.fractionNanos[slot] ?? 0
      const precision = block.precision[slot] ?? 0
      const suffix = precision === 0 ? '' : '.' + String(fractionNanos).padStart(9, '0').slice(0, precision)
      const at = new Date(secondsMs).toISOString().slice(0, 19) + suffix + 'Z'
      const availableAtMs = secondsMs + Math.ceil(fractionNanos / 1_000_000)
      const bid = block.price[slot] ?? 0
      const ask = block.ask[slot] ?? 0
      const bidSize = block.bidSize[slot] ?? 0
      const askSize = block.askSize[slot] ?? 0
      const quote: Quote = {
        value: {
          provider: 'alpaca',
          ...sipExecutionFeed,
          universeId: universe.universeId,
          universeSymbolHash: universe.universeSymbolHash,
          marketSession,
          symbol,
          eventAt: at,
          ingestedAt: new Date(availableAtMs).toISOString(),
          sourceTopic: topic,
          sourcePartition: 0,
          sourceOffset: String(index),
          schemaVersion: 1,
          bidPrice: bid,
          askPrice: ask,
          bidSize,
          askSize,
        },
        availableAtMs,
        recordHash: Result.getOrThrow(canonicalHashV1Result({ kind: 'quote', symbol, at, bid, ask, bidSize, askSize })),
        sequence: index,
      }
      cached[symbolId] = { index, quote }
      return quote
    }

    return {
      hash: pin.sha256,
      startAt: resolvedStartAt,
      endAt: resolvedEndAt,
      universeId: universe.universeId,
      universeSymbolHash: universe.universeSymbolHash,
      symbols: Object.freeze(symbols),
      timeAt,
      entry: (index: number): Entry | undefined => {
        const block = blockAt(index)
        const atMs = timeAt(index)
        if (block === undefined || atMs === undefined) return
        const slot = index % blockSize
        if (block.session[slot] !== 0) {
          const quote = quoteByIndex(index)
          return quote === undefined ? undefined : { kind: 'quote', atMs, quote }
        }
        const symbol = symbols[block.symbol[slot] ?? -1]
        if (symbol === undefined) return
        return {
          kind: 'trade',
          atMs,
          symbol,
          price: block.price[slot] ?? 0,
          quote: quoteByIndex((block.precedingQuote[slot] ?? 0) - 1),
        }
      },
      quoteAt: (symbol: string, nowMs: number, source: ObservedQuoteSource | null): Quote | undefined => {
        if (source !== null) {
          const quote = quoteByIndex(Number(source.offset))
          return quote?.value.sourceOffset === source.offset &&
            source.topic === topic &&
            source.partition === 0 &&
            quote.value.symbol === symbol &&
            quote.availableAtMs === source.availableAtMs &&
            quote.availableAtMs <= nowMs
            ? quote
            : undefined
        }
        const symbolId = symbolIds.get(symbol)
        const indices = symbolId === undefined ? undefined : quoteIndices[symbolId]
        if (indices === undefined) return
        let low = 0
        let high = indices.length
        while (low < high) {
          const mid = Math.floor((low + high) / 2)
          if ((timeAt(indices[mid] ?? -1) ?? Infinity) <= nowMs) low = mid + 1
          else high = mid
        }
        return quoteByIndex(indices[low - 1] ?? -1)
      },
    }
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof EquityExecutionTapeFailure
        ? cause
        : new EquityExecutionTapeFailure({ message: 'Invalid equity execution tape', cause }),
    ),
  )

export const readEquityExecutionTape = <E, R>(
  compressed: Stream.Stream<Uint8Array, E, R>,
  reference: EquityExecutionTapeReference,
  universe: TapeScope,
) => readVerifiedEquityExecutionTape(compressed, reference, universe)

/** Stream-verify a SHA-256-pinned compressed tape and read its declared interval from the verified header. */
export const verifyPinnedEquityExecutionTape = <E, R>(
  compressed: Stream.Stream<Uint8Array, E, R>,
  expectedSha256: string,
  universe: TapeScope,
) => readVerifiedEquityExecutionTape(compressed, { sha256: expectedSha256 }, universe)

export type EquityExecutionTape = Effect.Success<ReturnType<typeof readEquityExecutionTape>>

export const equityStopTradeQuote = (input: {
  readonly tape: EquityExecutionTape
  readonly index: number
  readonly symbol: string
  readonly side: OrderSide
  readonly stopMicros: string
  readonly atMs: number
  readonly maximumQuoteAgeMs: number
}): Quote | undefined => {
  const event = input.tape.entry(input.index)
  if (
    event?.kind !== 'trade' ||
    event.atMs !== input.atMs ||
    event.symbol !== input.symbol ||
    event.quote === undefined
  )
    return
  const { quote, price } = event
  const stopPrice = Number(input.stopMicros) / 1_000_000
  return replayQuoteRejection(quote, event.symbol, event.atMs, {
    ...sipExecutionFeed,
    maximumQuoteAgeMs: input.maximumQuoteAgeMs,
  }) === null &&
    price >= quote.value.bidPrice &&
    price <= quote.value.askPrice &&
    (input.side === OrderSide.Buy ? price >= stopPrice : price <= stopPrice)
    ? quote
    : undefined
}
