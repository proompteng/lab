import { Schema } from 'effect'

import { MarketKind } from '../instruments'
import { marketHistoryMinutes } from '../market-data/history'
import {
  RANGE_LOCATION_LITERALS,
  VOLUME_RATIO_LITERALS,
  classifyPriceRangeLocation,
  classifyVolumeRatioValue,
  parseUtcNanos,
} from './xenon-observed-market'
import {
  SampledBucketCoverageSchema,
  SampledDirectionalFlowSchema,
  UNAVAILABLE_ORDER_FLOW_SUMMARY,
  classifyCompleted5sOrderFlow,
  type Completed5sOrderFlowEvidence,
} from './xenon-order-flow'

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

export const UNAVAILABLE_TAPE_CONTEXT: XenonTapeContext = Object.freeze({
  thirtyToFifteenMinutePath: 'UNAVAILABLE',
  fiveToOneMinutePath: 'UNAVAILABLE',
  latestOneMinuteMoveVsVolatility: 'UNAVAILABLE',
  recentWindowRangeLocation: 'UNAVAILABLE',
  fifteenMinuteVsPriorShareVolume: 'UNAVAILABLE',
  latestPrintVsQuote: 'UNAVAILABLE',
})

export const TapeContextWithOrderFlowSchema = Schema.Struct({
  ...TapeContextSchema.fields,
  sampledQuoteFlowCoverage: SampledBucketCoverageSchema,
  sampledTradeFlowCoverage: SampledBucketCoverageSchema,
  sampledQuoteOrderFlow: SampledDirectionalFlowSchema,
  sampledTradeTickFlow: SampledDirectionalFlowSchema,
})

export type XenonTapeContextWithOrderFlow = typeof TapeContextWithOrderFlowSchema.Type

export const XenonTapeContextAnySchema = Schema.Union([TapeContextWithOrderFlowSchema, TapeContextSchema])
export type XenonTapeContextAny = typeof XenonTapeContextAnySchema.Type

export const isTapeContextWithOrderFlow = (value: XenonTapeContextAny): value is XenonTapeContextWithOrderFlow =>
  'sampledQuoteFlowCoverage' in value

export const UNAVAILABLE_TAPE_CONTEXT_WITH_ORDER_FLOW: XenonTapeContextWithOrderFlow = Object.freeze({
  ...UNAVAILABLE_TAPE_CONTEXT,
  ...UNAVAILABLE_ORDER_FLOW_SUMMARY,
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

export const tapeContextWithOrderFlowForCandidate = (input: {
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly observedAt: string
  readonly windowEndAt: string
  readonly lastBarEventAt: string
  readonly lastClose: number
  readonly maximumQuoteAgeMs: number
  readonly session: unknown
  readonly candidate: unknown
  readonly completedOrderFlow: Pick<Completed5sOrderFlowEvidence, 'quoteBuckets' | 'tradeBuckets'> | undefined
}): XenonTapeContextWithOrderFlow => ({
  ...tapeContextForCandidate(input),
  ...classifyCompleted5sOrderFlow(input.completedOrderFlow, input.side),
})
