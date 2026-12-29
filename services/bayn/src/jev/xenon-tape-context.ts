import { Schema } from 'effect'

import { intradayInstantNanos, isCanonicalIntradaySecond } from '../market-data/intraday/time'
import { isUtcSourceTimestamp } from '../schemas'

export const TAPE_CONTEXT_MAX_BYTES = 500

const MINUTE_NANOS = 60_000_000_000n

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
  mediumWindowPath: ExactWindowPathSchema,
  shortWindowPath: ExactWindowPathSchema,
  latestMoveVsVolatility: Schema.Literals([
    'FLAT',
    'WITHIN_VOLATILITY',
    'ELEVATED_VS_VOLATILITY',
    'OUTSIZED_VS_VOLATILITY',
    'UNAVAILABLE',
  ]),
  priceRangeLocation: Schema.Literals(['LOWER_THIRD', 'MIDDLE_THIRD', 'UPPER_THIRD', 'FLAT_RANGE', 'UNAVAILABLE']),
  volumeParticipation: Schema.Literals([
    'ZERO_RECENT',
    'SHARPLY_LOWER',
    'LOWER',
    'MATCHING',
    'HIGHER',
    'SURGING',
    'UNAVAILABLE',
  ]),
  windowCoverage: Schema.Literals(['COMPLETE', 'SPARSE', 'UNAVAILABLE']),
  quoteBalance: Schema.Literals(['BID_DOMINANT', 'BID_HEAVY', 'BALANCED', 'ASK_HEAVY', 'ASK_DOMINANT', 'UNAVAILABLE']),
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

type WindowPath = typeof ExactWindowPathSchema.Type

export const UNAVAILABLE_TAPE_CONTEXT: XenonTapeContext = Object.freeze({
  mediumWindowPath: 'UNAVAILABLE',
  shortWindowPath: 'UNAVAILABLE',
  latestMoveVsVolatility: 'UNAVAILABLE',
  priceRangeLocation: 'UNAVAILABLE',
  volumeParticipation: 'UNAVAILABLE',
  windowCoverage: 'UNAVAILABLE',
  quoteBalance: 'UNAVAILABLE',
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

const parseUtcNanos = (value: unknown): bigint | null => {
  if (typeof value !== 'string' || !isUtcSourceTimestamp(value)) return null
  if (!isCanonicalIntradaySecond(value.slice(0, 19))) return null
  return intradayInstantNanos(value)
}

const isValidReturnBps = (value: number | null): value is number => value !== null && value > -10_000

const classifyExactWindowPath = (outerReturnBps: number | null, innerReturnBps: number | null): WindowPath => {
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

const classifyLatestMoveVsVolatility = (
  ret1Bps: number | null,
  volBps: number | null,
  observedBarCount: number | null,
): XenonTapeContext['latestMoveVsVolatility'] => {
  if (observedBarCount === null || observedBarCount < 3) return 'UNAVAILABLE'
  if (!isValidReturnBps(ret1Bps) || volBps === null || volBps < 0) return 'UNAVAILABLE'
  const move = Math.abs(ret1Bps)
  if (move === 0 && volBps === 0) return 'FLAT'
  if (move <= volBps) return 'WITHIN_VOLATILITY'
  if (move <= volBps * 2) return 'ELEVATED_VS_VOLATILITY'
  return 'OUTSIZED_VS_VOLATILITY'
}

const classifyPriceRangeLocation = (
  lastClose: number,
  rangeLow: number | null,
  rangeHigh: number | null,
): XenonTapeContext['priceRangeLocation'] => {
  if (
    !Number.isFinite(lastClose) ||
    lastClose <= 0 ||
    rangeLow === null ||
    rangeHigh === null ||
    rangeLow <= 0 ||
    rangeHigh < rangeLow ||
    lastClose < rangeLow ||
    lastClose > rangeHigh
  ) {
    return 'UNAVAILABLE'
  }
  const span = rangeHigh - rangeLow
  if (span === 0) return 'FLAT_RANGE'
  const offset = lastClose - rangeLow
  if (offset * 3 < span) return 'LOWER_THIRD'
  if (offset * 3 > span * 2) return 'UPPER_THIRD'
  return 'MIDDLE_THIRD'
}

const classifyWindowCoverage = (
  observedBarCount: number | null,
  expectedBarCount: number | null,
  missingMinuteAt: unknown,
): XenonTapeContext['windowCoverage'] => {
  if (
    observedBarCount === null ||
    expectedBarCount === null ||
    expectedBarCount <= 0 ||
    observedBarCount > expectedBarCount ||
    !Array.isArray(missingMinuteAt)
  ) {
    return 'UNAVAILABLE'
  }
  for (const entry of missingMinuteAt) {
    if (parseUtcNanos(entry) === null) return 'UNAVAILABLE'
  }
  if (observedBarCount + missingMinuteAt.length !== expectedBarCount) return 'UNAVAILABLE'
  return observedBarCount === expectedBarCount && missingMinuteAt.length === 0 ? 'COMPLETE' : 'SPARSE'
}

const classifyVolumeParticipation = (
  ratio: number | null,
  observedBarCount: number | null,
  expectedBarCount: number | null,
  totalVolume: number | null,
): XenonTapeContext['volumeParticipation'] => {
  if (
    ratio === null ||
    ratio < 0 ||
    observedBarCount === null ||
    expectedBarCount === null ||
    expectedBarCount < 30 ||
    observedBarCount < 30 ||
    totalVolume === null ||
    totalVolume <= 0
  ) {
    return 'UNAVAILABLE'
  }
  if (ratio === 0) return 'ZERO_RECENT'
  if (ratio < 0.5) return 'SHARPLY_LOWER'
  if (ratio < 1) return 'LOWER'
  if (ratio === 1) return 'MATCHING'
  if (ratio <= 2) return 'HIGHER'
  return 'SURGING'
}

interface ParsedQuote {
  readonly bid: number
  readonly ask: number
  readonly bidSize: number
  readonly askSize: number
}

const parseFreshQuote = (raw: unknown, maximumQuoteAgeMs: number): ParsedQuote | null => {
  const quote = asRecord(raw)
  if (quote === undefined) return null
  const bid = finiteNumber(quote['bid'])
  const ask = finiteNumber(quote['ask'])
  const bidSize = finiteNumber(quote['bidSize'])
  const askSize = finiteNumber(quote['askSize'])
  const ageMs = finiteNumber(quote['ageMs'])
  if (
    bid === null ||
    ask === null ||
    bidSize === null ||
    askSize === null ||
    ageMs === null ||
    bid <= 0 ||
    ask < bid ||
    bidSize <= 0 ||
    askSize <= 0 ||
    ageMs < 0 ||
    ageMs > maximumQuoteAgeMs
  ) {
    return null
  }
  return { bid, ask, bidSize, askSize }
}

const classifyQuoteBalance = (quote: ParsedQuote | null): XenonTapeContext['quoteBalance'] => {
  if (quote === null) return 'UNAVAILABLE'
  if (quote.bidSize > quote.askSize * 2) return 'BID_DOMINANT'
  if (quote.askSize > quote.bidSize * 2) return 'ASK_DOMINANT'
  if (quote.bidSize > quote.askSize) return 'BID_HEAVY'
  if (quote.askSize > quote.bidSize) return 'ASK_HEAVY'
  return 'BALANCED'
}

const classifyLatestPrintVsQuote = (
  rawTrade: unknown,
  quote: ParsedQuote | null,
  maximumQuoteAgeMs: number,
): XenonTapeContext['latestPrintVsQuote'] => {
  const trade = asRecord(rawTrade)
  if (quote === null || trade === undefined) return 'UNAVAILABLE'
  const price = finiteNumber(trade['price'])
  const size = finiteNumber(trade['size'])
  const ageMs = finiteNumber(trade['ageMs'])
  if (
    price === null ||
    size === null ||
    ageMs === null ||
    price <= 0 ||
    size <= 0 ||
    ageMs < 0 ||
    ageMs > maximumQuoteAgeMs
  ) {
    return 'UNAVAILABLE'
  }
  if (price > quote.ask) return 'ABOVE_ASK'
  if (price < quote.bid) return 'BELOW_BID'
  if (quote.bid === quote.ask) return 'AT_LOCKED_QUOTE'
  if (price === quote.ask) return 'AT_ASK'
  if (price === quote.bid) return 'AT_BID'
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
  const quoteClockValid =
    observedNanos !== null &&
    sessionObservedNanos === observedNanos &&
    candidate?.['symbol'] === input.symbol &&
    Number.isFinite(input.maximumQuoteAgeMs) &&
    input.maximumQuoteAgeMs >= 0
  if (!quoteClockValid || candidate === undefined) return UNAVAILABLE_TAPE_CONTEXT

  const quote = parseFreshQuote(candidate['quote'], input.maximumQuoteAgeMs)
  const quoteBalance = classifyQuoteBalance(quote)
  const latestPrintVsQuote = classifyLatestPrintVsQuote(candidate['latestTrade'], quote, input.maximumQuoteAgeMs)

  const priceWindow = asRecord(candidate['priceWindow'])
  const windowEndNanos = parseUtcNanos(input.windowEndAt)
  const sessionWindowEndNanos = parseUtcNanos(session?.['completedBarWindowEndsAt'])
  const priceWindowEndNanos = parseUtcNanos(priceWindow?.['contextEndAt'])
  const priceWindowStartNanos = parseUtcNanos(priceWindow?.['contextStartAt'])
  const lastBarNanos = parseUtcNanos(input.lastBarEventAt)

  const barClockValid =
    windowEndNanos !== null &&
    windowEndNanos <= observedNanos &&
    sessionWindowEndNanos === windowEndNanos &&
    priceWindowEndNanos === windowEndNanos &&
    priceWindowStartNanos !== null &&
    priceWindowStartNanos < windowEndNanos &&
    lastBarNanos !== null &&
    lastBarNanos + MINUTE_NANOS === windowEndNanos

  if (!barClockValid || priceWindow === undefined) {
    return {
      ...UNAVAILABLE_TAPE_CONTEXT,
      quoteBalance,
      latestPrintVsQuote,
    }
  }

  const returnsBps = asRecord(candidate['returnsBps'])
  const ret1 = finiteNumber(returnsBps?.['1'])
  const ret5 = finiteNumber(returnsBps?.['5'])
  const ret15 = finiteNumber(returnsBps?.['15'])
  const ret30 = finiteNumber(returnsBps?.['30'])
  const observedBarCount = nonNegativeInt(priceWindow['observedBarCount'])
  const expectedBarCount = nonNegativeInt(priceWindow['expectedBarCount'])
  const totalVolume = finiteNumber(priceWindow['totalVolume'])

  return {
    mediumWindowPath: classifyExactWindowPath(ret30, ret15),
    shortWindowPath: classifyExactWindowPath(ret5, ret1),
    latestMoveVsVolatility: classifyLatestMoveVsVolatility(
      ret1,
      finiteNumber(candidate['minuteLogReturnVolatilityBps']),
      observedBarCount,
    ),
    priceRangeLocation: classifyPriceRangeLocation(
      input.lastClose,
      finiteNumber(priceWindow['rangeLow']),
      finiteNumber(priceWindow['rangeHigh']),
    ),
    volumeParticipation: classifyVolumeParticipation(
      finiteNumber(candidate['recent15mVolumeToPrior15m']),
      observedBarCount,
      expectedBarCount,
      totalVolume,
    ),
    windowCoverage: classifyWindowCoverage(observedBarCount, expectedBarCount, priceWindow['missingMinuteAt']),
    quoteBalance,
    latestPrintVsQuote,
  }
}
