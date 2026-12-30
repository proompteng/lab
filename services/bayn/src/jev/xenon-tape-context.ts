import { Result, Schema } from 'effect'

import { MarketKind } from '../instruments'
import { marketHistoryMinutes } from '../market-data/history'
import { strictParseOptions } from '../schemas'
import { matchesObservedIexSource, type IexSource } from './signal-window'
import {
  RANGE_LOCATION_LITERALS,
  VOLUME_RATIO_LITERALS,
  classifyPriceRangeLocation,
  classifyVolumeRatio,
  classifyVolumeRatioValue,
  parseUtcNanos,
} from './xenon-observed-market'

export const TAPE_CONTEXT_MAX_BYTES = 500
export const XENON_TAPE_CONTEXT_V2_SCHEMA_VERSION = 'bayn.xenon-tape-context.v2' as const

const MINUTE_NANOS = 60_000_000_000n
const MS_NANOS = 1_000_000n

export const DirectionalWindowPathSchema = Schema.Literals([
  'FAVORABLE_FOLLOW_THROUGH',
  'FAVORABLE_PULLBACK',
  'FAVORABLE_STALLED',
  'FAVORABLE_REVERSED_ADVERSE',
  'ADVERSE_FOLLOW_THROUGH',
  'ADVERSE_PULLBACK',
  'ADVERSE_STALLED',
  'ADVERSE_REVERSED_FAVORABLE',
  'FLAT_TO_FAVORABLE',
  'FLAT_TO_ADVERSE',
  'FLAT',
  'UNAVAILABLE',
])

export const LatestPrintVsQuoteV2Schema = Schema.Literals([
  'ABOVE_ASK',
  'AT_ASK',
  'INSIDE_SPREAD',
  'AT_BID',
  'AT_LOCKED_QUOTE',
  'BELOW_BID',
  'PRINT_ABOVE_EARLIER_QUOTE',
  'PRINT_BELOW_EARLIER_QUOTE',
  'QUOTE_ABOVE_PRIOR_PRINT',
  'QUOTE_BELOW_PRIOR_PRINT',
  'PRIOR_PRINT_IN_LATER_QUOTE',
  'UNAVAILABLE',
])

export const TapeContextV2Schema = Schema.Struct({
  schemaVersion: Schema.Literal(XENON_TAPE_CONTEXT_V2_SCHEMA_VERSION),
  thirtyToFifteenMinutePath: DirectionalWindowPathSchema,
  fiveToOneMinutePath: DirectionalWindowPathSchema,
  latestOneMinuteMoveVsVolatility: Schema.Literals([
    'FLAT',
    'WITHIN_VOLATILITY',
    'ELEVATED_VS_VOLATILITY',
    'OUTSIZED_VS_VOLATILITY',
    'UNAVAILABLE',
  ]),
  recentWindowRangeLocation: Schema.Literals([...RANGE_LOCATION_LITERALS, 'UNAVAILABLE']),
  fifteenMinuteVsPriorShareVolume: Schema.Literals([...VOLUME_RATIO_LITERALS, 'UNAVAILABLE']),
  latestPrintVsQuote: LatestPrintVsQuoteV2Schema,
})

export type XenonTapeContextV2 = typeof TapeContextV2Schema.Type

export const UNAVAILABLE_TAPE_CONTEXT_V2: XenonTapeContextV2 = Object.freeze({
  schemaVersion: XENON_TAPE_CONTEXT_V2_SCHEMA_VERSION,
  thirtyToFifteenMinutePath: 'UNAVAILABLE',
  fiveToOneMinutePath: 'UNAVAILABLE',
  latestOneMinuteMoveVsVolatility: 'UNAVAILABLE',
  recentWindowRangeLocation: 'UNAVAILABLE',
  fifteenMinuteVsPriorShareVolume: 'UNAVAILABLE',
  latestPrintVsQuote: 'UNAVAILABLE',
})

export interface TapeContextV2Bar {
  readonly symbol: string
  readonly eventAt: string
  readonly ingestedAt: string
  readonly marketSession: string
  readonly final: boolean
  readonly open: number
  readonly high: number
  readonly low: number
  readonly close: number
  readonly volume: number
  readonly provider?: string
  readonly feed?: string
  readonly delayClass?: string
  readonly universeId?: string
  readonly universeSymbolHash?: string
}

export interface TapeContextV2Quote {
  readonly symbol?: string
  readonly bidPrice: number
  readonly askPrice: number
  readonly bidSize: number
  readonly askSize: number
  readonly eventAt: string
  readonly ingestedAt?: string
  readonly marketSession?: string
  readonly provider?: string
  readonly feed?: string
  readonly delayClass?: string
  readonly universeId?: string
  readonly universeSymbolHash?: string
}

export interface TapeContextV2Trade {
  readonly symbol?: string
  readonly price: number
  readonly size: number
  readonly eventAt: string
  readonly ingestedAt?: string
  readonly marketSession?: string
  readonly provider?: string
  readonly feed?: string
  readonly delayClass?: string
  readonly universeId?: string
  readonly universeSymbolHash?: string
}

export interface TapeContextV2Input {
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly observedAt: string
  readonly sessionOpenAt: string
  readonly windowEndAt: string
  readonly maximumQuoteAgeMs: number
  readonly bars: readonly TapeContextV2Bar[]
  readonly quote: TapeContextV2Quote | undefined
  readonly latestTrade: TapeContextV2Trade | undefined
  readonly excluded?: boolean
  readonly source?: IexSource
}

export const ExactWindowPathSchema = Schema.Literals([
  'UP_FOLLOW_THROUGH',
  'DOWN_FOLLOW_THROUGH',
  'UP_REVERSED_DOWN',
  'DOWN_REVERSED_UP',
  'FLAT_TO_UP',
  'FLAT_TO_DOWN',
  'UP_STALLED',
  'DOWN_STALLED',
  'FLAT',
  'UNAVAILABLE',
])

export const TapeContextSchema = Schema.Struct({
  thirtyToFifteenMinutePath: ExactWindowPathSchema,
  fiveToOneMinutePath: ExactWindowPathSchema,
  latestOneMinuteMoveVsVolatility: Schema.Literals([
    'FLAT',
    'WITHIN_VOLATILITY',
    'ELEVATED_VS_VOLATILITY',
    'OUTSIZED_VS_VOLATILITY',
    'UNAVAILABLE',
  ]),
  recentWindowRangeLocation: Schema.Literals([...RANGE_LOCATION_LITERALS, 'UNAVAILABLE']),
  fifteenMinuteVsPriorShareVolume: Schema.Literals([...VOLUME_RATIO_LITERALS, 'UNAVAILABLE']),
  latestPrintVsQuote: Schema.Literals([
    'ABOVE_ASK',
    'AT_ASK',
    'INSIDE_SPREAD',
    'AT_BID',
    'AT_LOCKED_QUOTE',
    'BELOW_BID',
    'UNAVAILABLE',
  ]),
})

export type XenonTapeContext = typeof TapeContextSchema.Type

export const XenonTapeContextAnySchema = Schema.Union([TapeContextSchema, TapeContextV2Schema])
export type XenonTapeContextAny = typeof XenonTapeContextAnySchema.Type

const decodeTapeContextV1 = Schema.decodeUnknownResult(TapeContextSchema, strictParseOptions)
const decodeTapeContextV2 = Schema.decodeUnknownResult(TapeContextV2Schema, strictParseOptions)

/** Strict V1 guard that rejects V2 objects carrying `schemaVersion` even when enum values overlap. */
export const isTapeContextV1 = (value: unknown): value is XenonTapeContext => {
  const rec = asRecord(value)
  if (rec === undefined || 'schemaVersion' in rec) return false
  return Result.isSuccess(decodeTapeContextV1(value))
}

/** Strict V2 guard requiring the explicit `bayn.xenon-tape-context.v2` discriminator. */
export const isTapeContextV2 = (value: unknown): value is XenonTapeContextV2 => {
  const rec = asRecord(value)
  if (rec === undefined || !('schemaVersion' in rec)) return false
  return Result.isSuccess(decodeTapeContextV2(value))
}

export const UNAVAILABLE_TAPE_CONTEXT: XenonTapeContext = Object.freeze({
  thirtyToFifteenMinutePath: 'UNAVAILABLE',
  fiveToOneMinutePath: 'UNAVAILABLE',
  latestOneMinuteMoveVsVolatility: 'UNAVAILABLE',
  recentWindowRangeLocation: 'UNAVAILABLE',
  fifteenMinuteVsPriorShareVolume: 'UNAVAILABLE',
  latestPrintVsQuote: 'UNAVAILABLE',
})

const asRecord = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined

const finiteNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null

const nonNegativeInt = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null

const isValidReturnBps = (value: number | null): value is number => value !== null && value > -10_000

const classifyExactWindowPath = (
  outerReturnBps: number | null,
  innerReturnBps: number | null,
): typeof ExactWindowPathSchema.Type => {
  if (!isValidReturnBps(outerReturnBps) || !isValidReturnBps(innerReturnBps)) return 'UNAVAILABLE'
  const priorDelta = outerReturnBps - innerReturnBps
  if (priorDelta > 0) {
    return innerReturnBps > 0 ? 'UP_FOLLOW_THROUGH' : innerReturnBps < 0 ? 'UP_REVERSED_DOWN' : 'UP_STALLED'
  }
  if (priorDelta < 0) {
    return innerReturnBps < 0 ? 'DOWN_FOLLOW_THROUGH' : innerReturnBps > 0 ? 'DOWN_REVERSED_UP' : 'DOWN_STALLED'
  }
  return innerReturnBps > 0 ? 'FLAT_TO_UP' : innerReturnBps < 0 ? 'FLAT_TO_DOWN' : 'FLAT'
}

const classifyLatestOneMinuteMoveVsVolatility = (
  ret1Bps: number | null,
  volBps: number | null,
  observedBarCount: number | null,
): XenonTapeContext['latestOneMinuteMoveVsVolatility'] => {
  if (observedBarCount === null || observedBarCount < 3) return 'UNAVAILABLE'
  if (!isValidReturnBps(ret1Bps) || volBps === null || volBps < 0) return 'UNAVAILABLE'
  const move = Math.abs(ret1Bps)
  if (move === 0 && volBps === 0) return 'FLAT'
  if (move <= volBps) return 'WITHIN_VOLATILITY'
  if (move <= volBps * 2) return 'ELEVATED_VS_VOLATILITY'
  return 'OUTSIZED_VS_VOLATILITY'
}

const coveredMinutes = (
  start: bigint,
  end: bigint,
  observedBarCount: number | null,
  expectedBarCount: number | null,
  missingMinuteAt: unknown,
): ((minutes: number) => boolean) | undefined => {
  if (
    observedBarCount === null ||
    observedBarCount < 1 ||
    expectedBarCount === null ||
    expectedBarCount > marketHistoryMinutes[MarketKind.Equity] ||
    !Array.isArray(missingMinuteAt) ||
    observedBarCount + missingMinuteAt.length !== expectedBarCount ||
    end % MINUTE_NANOS !== 0n ||
    end - start !== BigInt(expectedBarCount) * MINUTE_NANOS
  )
    return undefined
  const missing = new Set<number>()
  let previous = start - MINUTE_NANOS
  for (const entry of missingMinuteAt) {
    const time = parseUtcNanos(entry)
    if (time === null || time <= previous || time >= end - MINUTE_NANOS || time % MINUTE_NANOS !== 0n) {
      return undefined
    }
    missing.add(Number((end - time) / MINUTE_NANOS))
    previous = time
  }
  return (minutes) => minutes <= expectedBarCount && !missing.has(minutes)
}

const classifyFifteenMinuteShareVolume = (
  ratio: number | null,
  observedBarCount: number | null,
  expectedBarCount: number | null,
  totalVolume: number | null,
): XenonTapeContext['fifteenMinuteVsPriorShareVolume'] => {
  if (
    observedBarCount === null ||
    expectedBarCount === null ||
    expectedBarCount < 30 ||
    observedBarCount < 30 ||
    totalVolume === null ||
    totalVolume <= 0
  ) {
    return 'UNAVAILABLE'
  }
  return classifyVolumeRatioValue(ratio)
}

const classifyLatestPrintVsQuote = (
  rawTrade: unknown,
  rawQuote: unknown,
  maximumQuoteAgeMs: number,
): XenonTapeContext['latestPrintVsQuote'] => {
  const quote = asRecord(rawQuote)
  const trade = asRecord(rawTrade)
  if (quote === undefined || trade === undefined) return 'UNAVAILABLE'
  const bid = finiteNumber(quote['bid'])
  const ask = finiteNumber(quote['ask'])
  const bidSize = finiteNumber(quote['bidSize'])
  const askSize = finiteNumber(quote['askSize'])
  const quoteAgeMs = finiteNumber(quote['ageMs'])
  const price = finiteNumber(trade['price'])
  const size = finiteNumber(trade['size'])
  const tradeAgeMs = finiteNumber(trade['ageMs'])
  if (
    bid === null ||
    ask === null ||
    bidSize === null ||
    askSize === null ||
    quoteAgeMs === null ||
    bid <= 0 ||
    ask < bid ||
    bidSize <= 0 ||
    askSize <= 0 ||
    quoteAgeMs < 0 ||
    quoteAgeMs > maximumQuoteAgeMs ||
    price === null ||
    size === null ||
    tradeAgeMs === null ||
    price <= 0 ||
    size <= 0 ||
    tradeAgeMs < 0 ||
    tradeAgeMs > maximumQuoteAgeMs
  ) {
    return 'UNAVAILABLE'
  }
  if (price > ask) return 'ABOVE_ASK'
  if (price < bid) return 'BELOW_BID'
  if (bid === ask) return 'AT_LOCKED_QUOTE'
  if (price === ask) return 'AT_ASK'
  if (price === bid) return 'AT_BID'
  return 'INSIDE_SPREAD'
}

export const tapeContextForCandidate = (input: {
  readonly symbol: string
  readonly observedAt: string
  readonly windowEndAt: string
  readonly lastBarEventAt: string
  readonly lastClose: number
  readonly maximumQuoteAgeMs: number
  readonly session: unknown
  readonly candidate: unknown
}): XenonTapeContext => {
  const session = asRecord(input.session)
  const candidate = asRecord(input.candidate)
  const observedNanos = parseUtcNanos(input.observedAt)
  const sessionObservedNanos = parseUtcNanos(session?.['observedAt'])
  if (
    observedNanos === null ||
    sessionObservedNanos !== observedNanos ||
    candidate === undefined ||
    candidate['symbol'] !== input.symbol ||
    !Number.isFinite(input.maximumQuoteAgeMs) ||
    input.maximumQuoteAgeMs < 0
  ) {
    return UNAVAILABLE_TAPE_CONTEXT
  }

  const latestPrintVsQuote = classifyLatestPrintVsQuote(
    candidate['latestTrade'],
    candidate['quote'],
    input.maximumQuoteAgeMs,
  )

  const priceWindow = asRecord(candidate['priceWindow'])
  const windowEndNanos = parseUtcNanos(input.windowEndAt)
  const sessionWindowEndNanos = parseUtcNanos(session?.['completedBarWindowEndsAt'])
  const priceWindowEndNanos = parseUtcNanos(priceWindow?.['contextEndAt'])
  const priceWindowStartNanos = parseUtcNanos(priceWindow?.['contextStartAt'])
  const lastBarNanos = parseUtcNanos(input.lastBarEventAt)
  const observedBarCount = nonNegativeInt(priceWindow?.['observedBarCount'])
  const expectedBarCount = nonNegativeInt(priceWindow?.['expectedBarCount'])

  const covered =
    priceWindow !== undefined &&
    windowEndNanos !== null &&
    windowEndNanos <= observedNanos &&
    sessionWindowEndNanos === windowEndNanos &&
    priceWindowEndNanos === windowEndNanos &&
    priceWindowStartNanos !== null &&
    priceWindowStartNanos < windowEndNanos &&
    lastBarNanos !== null &&
    lastBarNanos + MINUTE_NANOS === windowEndNanos
      ? coveredMinutes(
          priceWindowStartNanos,
          windowEndNanos,
          observedBarCount,
          expectedBarCount,
          priceWindow['missingMinuteAt'],
        )
      : undefined

  if (covered === undefined || priceWindow === undefined) {
    return { ...UNAVAILABLE_TAPE_CONTEXT, latestPrintVsQuote }
  }

  const returnsBps = asRecord(candidate['returnsBps'])
  const exactReturn = (minutes: number) => (covered(minutes) ? finiteNumber(returnsBps?.[String(minutes)]) : null)
  const ret1 = exactReturn(1)
  return {
    thirtyToFifteenMinutePath: classifyExactWindowPath(exactReturn(30), exactReturn(15)),
    fiveToOneMinutePath: classifyExactWindowPath(exactReturn(5), ret1),
    latestOneMinuteMoveVsVolatility: classifyLatestOneMinuteMoveVsVolatility(
      ret1,
      finiteNumber(candidate['minuteLogReturnVolatilityBps']),
      observedBarCount,
    ),
    recentWindowRangeLocation: classifyPriceRangeLocation(
      input.lastClose,
      finiteNumber(priceWindow['rangeLow']),
      finiteNumber(priceWindow['rangeHigh']),
    ),
    fifteenMinuteVsPriorShareVolume: classifyFifteenMinuteShareVolume(
      finiteNumber(candidate['recent15mVolumeToPrior15m']),
      observedBarCount,
      expectedBarCount,
      finiteNumber(priceWindow['totalVolume']),
    ),
    latestPrintVsQuote,
  }
}

interface OptionalSourceIdentity {
  readonly provider?: string
  readonly feed?: string
  readonly delayClass?: string
  readonly universeId?: string
  readonly universeSymbolHash?: string
}

const matchesOptionalSource = (record: OptionalSourceIdentity, source: IexSource | undefined): boolean => {
  if (source === undefined) return true
  if (
    typeof record.provider !== 'string' ||
    typeof record.feed !== 'string' ||
    typeof record.delayClass !== 'string' ||
    typeof record.universeId !== 'string' ||
    typeof record.universeSymbolHash !== 'string'
  ) {
    return false
  }
  return matchesObservedIexSource(record as IexSource & { readonly provider: string }, source)
}

const isValidTimestampedQuote = (
  quote: TapeContextV2Quote | undefined,
  symbol: string,
  observedNanos: bigint,
  maxAgeNanos: bigint,
  source: IexSource | undefined,
): { readonly quote: TapeContextV2Quote; readonly eventNanos: bigint } | null => {
  if (quote === undefined) return null
  if (quote.symbol !== undefined && quote.symbol !== symbol) return null
  if (source !== undefined && (quote.marketSession !== 'regular' || !matchesOptionalSource(quote, source))) {
    return null
  }
  if (
    !Number.isFinite(quote.bidPrice) ||
    !Number.isFinite(quote.askPrice) ||
    !Number.isFinite(quote.bidSize) ||
    !Number.isFinite(quote.askSize) ||
    quote.bidPrice <= 0 ||
    quote.askPrice < quote.bidPrice ||
    quote.bidSize <= 0 ||
    quote.askSize <= 0
  ) {
    return null
  }
  const eventNanos = parseUtcNanos(quote.eventAt)
  if (eventNanos === null || eventNanos > observedNanos || observedNanos - eventNanos > maxAgeNanos) {
    return null
  }
  if (quote.ingestedAt !== undefined) {
    const ingestedNanos = parseUtcNanos(quote.ingestedAt)
    if (ingestedNanos === null || ingestedNanos > observedNanos) return null
  }
  return { quote, eventNanos }
}

const isValidTimestampedTrade = (
  trade: TapeContextV2Trade | undefined,
  symbol: string,
  observedNanos: bigint,
  maxAgeNanos: bigint,
  source: IexSource | undefined,
): { readonly trade: TapeContextV2Trade; readonly eventNanos: bigint } | null => {
  if (trade === undefined) return null
  if (trade.symbol !== undefined && trade.symbol !== symbol) return null
  if (source !== undefined && (trade.marketSession !== 'regular' || !matchesOptionalSource(trade, source))) {
    return null
  }
  if (!Number.isFinite(trade.price) || !Number.isFinite(trade.size) || trade.price <= 0 || trade.size <= 0) {
    return null
  }
  const eventNanos = parseUtcNanos(trade.eventAt)
  if (eventNanos === null || eventNanos > observedNanos || observedNanos - eventNanos > maxAgeNanos) {
    return null
  }
  if (trade.ingestedAt !== undefined) {
    const ingestedNanos = parseUtcNanos(trade.ingestedAt)
    if (ingestedNanos === null || ingestedNanos > observedNanos) return null
  }
  return { trade, eventNanos }
}

const classifyPrintPlacement = (
  price: number,
  bidPrice: number,
  askPrice: number,
  order: -1 | 0 | 1,
): XenonTapeContextV2['latestPrintVsQuote'] => {
  if (order < 0) {
    if (price > askPrice) return 'QUOTE_BELOW_PRIOR_PRINT'
    if (price < bidPrice) return 'QUOTE_ABOVE_PRIOR_PRINT'
    return 'PRIOR_PRINT_IN_LATER_QUOTE'
  }
  if (order > 0) {
    if (price > askPrice) return 'PRINT_ABOVE_EARLIER_QUOTE'
    if (price < bidPrice) return 'PRINT_BELOW_EARLIER_QUOTE'
    if (bidPrice === askPrice) return 'AT_LOCKED_QUOTE'
    if (price === askPrice) return 'AT_ASK'
    if (price === bidPrice) return 'AT_BID'
    return 'INSIDE_SPREAD'
  }
  if (price > askPrice) return 'ABOVE_ASK'
  if (price < bidPrice) return 'BELOW_BID'
  if (bidPrice === askPrice) return 'AT_LOCKED_QUOTE'
  if (price === askPrice) return 'AT_ASK'
  if (price === bidPrice) return 'AT_BID'
  return 'INSIDE_SPREAD'
}

const classifyLatestPrintVsQuoteV2 = (
  input: TapeContextV2Input,
  observedNanos: bigint,
  maxAgeNanos: bigint,
): XenonTapeContextV2['latestPrintVsQuote'] => {
  const validQuote = isValidTimestampedQuote(input.quote, input.symbol, observedNanos, maxAgeNanos, input.source)
  const validTrade = isValidTimestampedTrade(input.latestTrade, input.symbol, observedNanos, maxAgeNanos, input.source)
  if (validQuote === null || validTrade === null) return 'UNAVAILABLE'
  const order: -1 | 0 | 1 =
    validTrade.eventNanos < validQuote.eventNanos ? -1 : validTrade.eventNanos > validQuote.eventNanos ? 1 : 0
  return classifyPrintPlacement(validTrade.trade.price, validQuote.quote.bidPrice, validQuote.quote.askPrice, order)
}

interface OhlcvBar {
  readonly open: number
  readonly high: number
  readonly low: number
  readonly close: number
  readonly volume: number
}

const isValidBarOhlcv = (bar: OhlcvBar): boolean =>
  Number.isFinite(bar.open) &&
  Number.isFinite(bar.high) &&
  Number.isFinite(bar.low) &&
  Number.isFinite(bar.close) &&
  Number.isFinite(bar.volume) &&
  bar.open > 0 &&
  bar.low > 0 &&
  bar.close > 0 &&
  bar.high >= bar.low &&
  bar.high >= bar.open &&
  bar.high >= bar.close &&
  bar.low <= bar.open &&
  bar.low <= bar.close &&
  bar.volume >= 0

const hasContiguousBars = (byMinutesAgo: ReadonlyMap<number, OhlcvBar>, start: number, end: number): boolean => {
  for (let m = start; m <= end; m += 1) {
    if (!byMinutesAgo.has(m)) return false
  }
  return true
}

const classifyDisjointDirectionalPath = (
  byMinutesAgo: ReadonlyMap<number, OhlcvBar>,
  outerMinutes: number,
  innerMinutes: number,
  side: 'LONG' | 'SHORT',
): typeof DirectionalWindowPathSchema.Type => {
  if (!hasContiguousBars(byMinutesAgo, 1, outerMinutes)) return 'UNAVAILABLE'
  const outerBar = byMinutesAgo.get(outerMinutes)
  const splitBar = byMinutesAgo.get(innerMinutes + 1)
  const latestBar = byMinutesAgo.get(1)
  if (outerBar === undefined || splitBar === undefined || latestBar === undefined) return 'UNAVAILABLE'
  const dir = side === 'LONG' ? 1 : -1
  const priorDir = dir * (splitBar.close - outerBar.open)
  const recentDir = dir * (latestBar.close - splitBar.close)
  const netDir = dir * (latestBar.close - outerBar.open)
  if (priorDir > 0) {
    if (recentDir > 0) return 'FAVORABLE_FOLLOW_THROUGH'
    if (recentDir === 0) return 'FAVORABLE_STALLED'
    return netDir > 0 ? 'FAVORABLE_PULLBACK' : 'FAVORABLE_REVERSED_ADVERSE'
  }
  if (priorDir < 0) {
    if (recentDir < 0) return 'ADVERSE_FOLLOW_THROUGH'
    if (recentDir === 0) return 'ADVERSE_STALLED'
    return netDir < 0 ? 'ADVERSE_PULLBACK' : 'ADVERSE_REVERSED_FAVORABLE'
  }
  if (recentDir > 0) return 'FLAT_TO_FAVORABLE'
  if (recentDir < 0) return 'FLAT_TO_ADVERSE'
  return 'FLAT'
}

const classifyLatestOneMinuteMoveVsRmsVolatility = (
  byMinutesAgo: ReadonlyMap<number, OhlcvBar>,
  recentWindowMinutes: number,
): XenonTapeContextV2['latestOneMinuteMoveVsVolatility'] => {
  const latestBar = byMinutesAgo.get(1)
  const priorBar = byMinutesAgo.get(2)
  if (latestBar === undefined || priorBar === undefined) return 'UNAVAILABLE'
  let sumSq = 0
  let pairCount = 0
  for (let m = 2; m < recentWindowMinutes; m += 1) {
    const newer = byMinutesAgo.get(m)
    const older = byMinutesAgo.get(m + 1)
    if (newer === undefined || older === undefined) continue
    const ret = Math.log(newer.close / older.close)
    if (!Number.isFinite(ret)) return 'UNAVAILABLE'
    sumSq += ret * ret
    pairCount += 1
  }
  if (pairCount < 2) return 'UNAVAILABLE'
  const rmsVol = Math.sqrt(sumSq / pairCount)
  const latestMove = Math.abs(Math.log(latestBar.close / priorBar.close))
  if (!Number.isFinite(latestMove) || !Number.isFinite(rmsVol)) return 'UNAVAILABLE'
  if (latestMove === 0 && rmsVol === 0) return 'FLAT'
  if (latestMove <= rmsVol) return 'WITHIN_VOLATILITY'
  if (latestMove <= rmsVol * 2) return 'ELEVATED_VS_VOLATILITY'
  return 'OUTSIZED_VS_VOLATILITY'
}

const summarizeTapeContextV2Bars = (
  byMinutesAgo: ReadonlyMap<number, OhlcvBar>,
  recentWindowMinutes: number,
  side: 'LONG' | 'SHORT',
  latestPrintVsQuote: XenonTapeContextV2['latestPrintVsQuote'],
): XenonTapeContextV2 => {
  const latestBar = byMinutesAgo.get(1)
  if (latestBar === undefined) {
    return { ...UNAVAILABLE_TAPE_CONTEXT_V2, latestPrintVsQuote }
  }
  let recentWindowRangeLocation: XenonTapeContextV2['recentWindowRangeLocation'] = 'UNAVAILABLE'
  if (hasContiguousBars(byMinutesAgo, 1, recentWindowMinutes)) {
    let rangeLow = Infinity
    let rangeHigh = -Infinity
    for (let m = 1; m <= recentWindowMinutes; m += 1) {
      const bar = byMinutesAgo.get(m)!
      if (bar.low < rangeLow) rangeLow = bar.low
      if (bar.high > rangeHigh) rangeHigh = bar.high
    }
    recentWindowRangeLocation = classifyPriceRangeLocation(latestBar.close, rangeLow, rangeHigh)
  }
  let fifteenMinuteVsPriorShareVolume: XenonTapeContextV2['fifteenMinuteVsPriorShareVolume'] = 'UNAVAILABLE'
  if (recentWindowMinutes === 30 && hasContiguousBars(byMinutesAgo, 1, 30)) {
    let recentVolume = 0
    let priorVolume = 0
    for (let m = 1; m <= 15; m += 1) recentVolume += byMinutesAgo.get(m)!.volume
    for (let m = 16; m <= 30; m += 1) priorVolume += byMinutesAgo.get(m)!.volume
    fifteenMinuteVsPriorShareVolume = classifyVolumeRatio(recentVolume, priorVolume)
  }
  return {
    schemaVersion: XENON_TAPE_CONTEXT_V2_SCHEMA_VERSION,
    thirtyToFifteenMinutePath: classifyDisjointDirectionalPath(byMinutesAgo, 30, 15, side),
    fiveToOneMinutePath: classifyDisjointDirectionalPath(byMinutesAgo, 5, 1, side),
    latestOneMinuteMoveVsVolatility: classifyLatestOneMinuteMoveVsRmsVolatility(byMinutesAgo, recentWindowMinutes),
    recentWindowRangeLocation,
    fifteenMinuteVsPriorShareVolume,
    latestPrintVsQuote,
  }
}

/**
 * Derives direction-normalized, disjoint-leg, temporally ordered tape context (`v2`) directly
 * from verified final regular-session bars and timestamped quote/trade observations.
 */
export const tapeContextV2ForCandidate = (input: TapeContextV2Input): XenonTapeContextV2 => {
  if (input.excluded === true || !Number.isFinite(input.maximumQuoteAgeMs) || input.maximumQuoteAgeMs < 0) {
    return UNAVAILABLE_TAPE_CONTEXT_V2
  }
  const observedNanos = parseUtcNanos(input.observedAt)
  if (observedNanos === null) return UNAVAILABLE_TAPE_CONTEXT_V2
  const maxAgeNanos = Number.isInteger(input.maximumQuoteAgeMs)
    ? BigInt(input.maximumQuoteAgeMs) * MS_NANOS
    : BigInt(Math.floor(input.maximumQuoteAgeMs * 1_000_000))
  const latestPrintVsQuote = classifyLatestPrintVsQuoteV2(input, observedNanos, maxAgeNanos)

  const sessionOpenNanos = parseUtcNanos(input.sessionOpenAt)
  const windowEndNanos = parseUtcNanos(input.windowEndAt)
  if (
    sessionOpenNanos === null ||
    windowEndNanos === null ||
    windowEndNanos <= sessionOpenNanos ||
    windowEndNanos > observedNanos ||
    (windowEndNanos - sessionOpenNanos) % MINUTE_NANOS !== 0n
  ) {
    return { ...UNAVAILABLE_TAPE_CONTEXT_V2, latestPrintVsQuote }
  }
  const elapsedMinutes = Number((windowEndNanos - sessionOpenNanos) / MINUTE_NANOS)
  const recentWindowMinutes = Math.min(30, elapsedMinutes)
  const recentStartNanos = windowEndNanos - BigInt(recentWindowMinutes) * MINUTE_NANOS

  const byMinutesAgo = new Map<number, OhlcvBar>()
  for (const bar of input.bars) {
    if (bar.symbol !== input.symbol) continue
    const eventNanos = parseUtcNanos(bar.eventAt)
    if (eventNanos === null) return { ...UNAVAILABLE_TAPE_CONTEXT_V2, latestPrintVsQuote }
    if (eventNanos < recentStartNanos) continue
    if (!bar.final || bar.marketSession !== 'regular' || !matchesOptionalSource(bar, input.source)) {
      return { ...UNAVAILABLE_TAPE_CONTEXT_V2, latestPrintVsQuote }
    }
    const ingestedNanos = parseUtcNanos(bar.ingestedAt)
    if (ingestedNanos === null || ingestedNanos > observedNanos) {
      return { ...UNAVAILABLE_TAPE_CONTEXT_V2, latestPrintVsQuote }
    }
    if (eventNanos >= windowEndNanos || (windowEndNanos - eventNanos) % MINUTE_NANOS !== 0n) {
      return { ...UNAVAILABLE_TAPE_CONTEXT_V2, latestPrintVsQuote }
    }
    if (!isValidBarOhlcv(bar)) {
      return { ...UNAVAILABLE_TAPE_CONTEXT_V2, latestPrintVsQuote }
    }
    const minutesAgo = Number((windowEndNanos - eventNanos) / MINUTE_NANOS)
    if (byMinutesAgo.has(minutesAgo)) {
      return { ...UNAVAILABLE_TAPE_CONTEXT_V2, latestPrintVsQuote }
    }
    byMinutesAgo.set(minutesAgo, bar)
  }

  return summarizeTapeContextV2Bars(byMinutesAgo, recentWindowMinutes, input.side, latestPrintVsQuote)
}

export interface TapeContextV2EvidenceInput {
  readonly side: 'LONG' | 'SHORT'
  readonly observedAt: string
  readonly sessionStartMs: number
  readonly windowEndMs: number
  readonly maximumQuoteAgeMs: number
  readonly bars: readonly (OhlcvBar & { readonly minuteBeforeWindowEnd: number })[]
  readonly quote: {
    readonly bid: number
    readonly ask: number
    readonly bidSize: number
    readonly askSize: number
    readonly ageMs: number
  }
  readonly latestTrade: {
    readonly price: number
    readonly size: number
    readonly ageMs: number
  } | null
}

/** Recomputes `tapeContext` (`v2`) from serialized entry evidence for fail-closed verification. */
export const tapeContextV2FromEvidence = (input: TapeContextV2EvidenceInput): XenonTapeContextV2 => {
  if (!Number.isFinite(input.maximumQuoteAgeMs) || input.maximumQuoteAgeMs < 0) {
    return UNAVAILABLE_TAPE_CONTEXT_V2
  }
  const observedNanos = parseUtcNanos(input.observedAt)
  if (observedNanos === null) return UNAVAILABLE_TAPE_CONTEXT_V2
  const maxAgeNanos = Number.isInteger(input.maximumQuoteAgeMs)
    ? BigInt(input.maximumQuoteAgeMs) * MS_NANOS
    : BigInt(Math.floor(input.maximumQuoteAgeMs * 1_000_000))

  let latestPrintVsQuote: XenonTapeContextV2['latestPrintVsQuote'] = 'UNAVAILABLE'
  const { quote, latestTrade } = input
  if (
    latestTrade !== null &&
    Number.isFinite(quote.bid) &&
    Number.isFinite(quote.ask) &&
    Number.isFinite(quote.bidSize) &&
    Number.isFinite(quote.askSize) &&
    Number.isFinite(quote.ageMs) &&
    quote.bid > 0 &&
    quote.ask >= quote.bid &&
    quote.bidSize > 0 &&
    quote.askSize > 0 &&
    Number.isFinite(latestTrade.price) &&
    Number.isFinite(latestTrade.size) &&
    Number.isFinite(latestTrade.ageMs) &&
    latestTrade.price > 0 &&
    quote.ageMs >= 0 &&
    quote.ageMs <= input.maximumQuoteAgeMs &&
    latestTrade.ageMs >= 0 &&
    latestTrade.ageMs <= input.maximumQuoteAgeMs
  ) {
    const quoteAgeNanosRaw = Math.round(quote.ageMs * 1_000_000)
    const tradeAgeNanosRaw = Math.round(latestTrade.ageMs * 1_000_000)
    if (Number.isSafeInteger(quoteAgeNanosRaw) && Number.isSafeInteger(tradeAgeNanosRaw)) {
      const quoteAgeNanos = BigInt(quoteAgeNanosRaw)
      const tradeAgeNanos = BigInt(tradeAgeNanosRaw)
      if (quoteAgeNanos >= 0n && quoteAgeNanos <= maxAgeNanos && tradeAgeNanos >= 0n && tradeAgeNanos <= maxAgeNanos) {
        const order: -1 | 0 | 1 = tradeAgeNanos > quoteAgeNanos ? -1 : tradeAgeNanos < quoteAgeNanos ? 1 : 0
        latestPrintVsQuote = classifyPrintPlacement(latestTrade.price, quote.bid, quote.ask, order)
      }
    }
  }

  const windowEndNanos = BigInt(input.windowEndMs) * MS_NANOS
  if (
    !Number.isSafeInteger(input.sessionStartMs) ||
    !Number.isSafeInteger(input.windowEndMs) ||
    input.windowEndMs <= input.sessionStartMs ||
    windowEndNanos > observedNanos ||
    (input.windowEndMs - input.sessionStartMs) % 60_000 !== 0
  ) {
    return { ...UNAVAILABLE_TAPE_CONTEXT_V2, latestPrintVsQuote }
  }
  const elapsedMinutes = (input.windowEndMs - input.sessionStartMs) / 60_000
  const recentWindowMinutes = Math.min(30, elapsedMinutes)
  const byMinutesAgo = new Map<number, OhlcvBar>()
  for (const bar of input.bars) {
    const minutesAgo = bar.minuteBeforeWindowEnd
    if (!Number.isInteger(minutesAgo) || minutesAgo < 1) {
      return { ...UNAVAILABLE_TAPE_CONTEXT_V2, latestPrintVsQuote }
    }
    if (minutesAgo > recentWindowMinutes) continue
    if (!isValidBarOhlcv(bar) || byMinutesAgo.has(minutesAgo)) {
      return { ...UNAVAILABLE_TAPE_CONTEXT_V2, latestPrintVsQuote }
    }
    byMinutesAgo.set(minutesAgo, bar)
  }
  return summarizeTapeContextV2Bars(byMinutesAgo, recentWindowMinutes, input.side, latestPrintVsQuote)
}
