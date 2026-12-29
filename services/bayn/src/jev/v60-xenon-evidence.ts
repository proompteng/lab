import { isDeepStrictEqual } from 'node:util'
import { Result, Schema } from 'effect'

import { equityFeatureSegmentStartMs } from '../equity-hours'
import { MarketKind } from '../instruments'
import { marketHistoryMinutes } from '../market-data/history'
import { UtcInstantSchema } from '../schemas'
import { priceNumberToMicros } from '../strategy/execution-model/fixed-point'
import { rollingXenonSchedule } from '../strategy/xenon-intraday-core/policy'
import { usdToMicros } from '../strategy/xenon-intraday-core/signals'
import type { VisualBar } from './chart-evidence'
import type { EntryInferenceMaterial } from './entry-inference-input'
import { jevSignalWindowEndMs } from './observation-query'
import { signalPriceMicros, signalWindowStatistics } from './signal-window'
import { MacroContextSchema } from './v47-equity-policy'
import type { XenonV59CandidateNumericalContext } from './v59-xenon-candidate-request'
import { WebullEntryContextSchema, verifyWebullEntryContext } from './webull-entry-context'
import { marketContextForCandidate } from './xenon-market-context'
import { parseUtcNanos } from './xenon-observed-market'
import { tapeContextForCandidate } from './xenon-tape-context'

const positive = Schema.Finite.check(Schema.isGreaterThan(0))
const age = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
const observedState = Schema.Struct({
  session: Schema.Struct({
    feed: Schema.Literal('iex'),
    barIntervalMinutes: Schema.Literal(1),
    observedAt: UtcInstantSchema,
    completedBarWindowEndsAt: UtcInstantSchema,
    completedBarWindowAgeMs: age,
  }),
  candidate: Schema.Struct({
    symbol: Schema.String,
    bars1m: Schema.Unknown,
    priceWindow: Schema.Struct({
      contextStartAt: UtcInstantSchema,
      contextEndAt: UtcInstantSchema,
      referenceAt: Schema.String,
      observedBarCount: Schema.Int,
      expectedBarCount: Schema.Int,
      missingMinuteAt: Schema.Array(Schema.String),
      referencePrice: positive,
      rangeHigh: positive,
      rangeLow: positive,
      totalVolume: Schema.Finite,
    }),
    returnsBps: Schema.Unknown,
    minuteLogReturnVolatilityBps: Schema.NullOr(Schema.Finite),
    recent15mVolumeToPrior15m: Schema.NullOr(Schema.Finite),
    quote: Schema.Struct({ bid: positive, ask: positive, bidSize: positive, askSize: positive, ageMs: age }),
    latestTrade: Schema.NullOr(Schema.Struct({ price: positive, size: positive, ageMs: age })),
  }),
  macro: MacroContextSchema,
  webullContext: WebullEntryContextSchema,
})
const isObservedState = Schema.is(observedState)

const matchesPriceWindow = (
  candidate: (typeof observedState.Type)['candidate'],
  bars: readonly VisualBar[],
  endMs: number,
  signalMinute: number,
) => {
  const window = candidate.priceWindow
  const count = Math.min(signalMinute + 1, marketHistoryMinutes[MarketKind.Equity])
  if (
    window.expectedBarCount !== count ||
    Date.parse(window.contextStartAt) !== endMs - count * 60_000 ||
    Date.parse(window.contextEndAt) !== endMs ||
    window.observedBarCount + window.missingMinuteAt.length !== count
  )
    return false
  let i = bars.length - 1
  let missing = window.missingMinuteAt.length
  let high = -Infinity
  let low = Infinity
  let volume = 0
  for (let offset = 1; offset <= count; offset++) {
    const bar = bars[i]
    if (bar?.minuteBeforeWindowEnd !== offset) {
      if (parseUtcNanos(window.missingMinuteAt[--missing]) !== BigInt(endMs - offset * 60_000) * 1_000_000n)
        return false
      continue
    }
    high = Math.max(high, bar.high)
    low = Math.min(low, bar.low)
    volume += bar.volume
    i--
  }
  const first = bars[i + 1]
  if (
    first === undefined ||
    missing !== 0 ||
    parseUtcNanos(window.referenceAt) !== BigInt(endMs - first.minuteBeforeWindowEnd * 60_000) * 1_000_000n
  )
    return false
  // Dorvud price-window receipts round binary64 values, not decimal strings.
  const rounded = (value: number) => Math.round(value * 1_000_000) / 1_000_000
  const stats = signalWindowStatistics(bars.slice(i + 1))
  return (
    window.referencePrice === rounded(first.open) &&
    window.rangeHigh === rounded(high) &&
    window.rangeLow === rounded(low) &&
    window.totalVolume === rounded(volume) &&
    isDeepStrictEqual(candidate.returnsBps, stats.returnsBps) &&
    candidate.minuteLogReturnVolatilityBps === stats.minuteLogReturnVolatilityBps &&
    candidate.recent15mVolumeToPrior15m === stats.recent15mVolumeToPrior15m
  )
}

export const matchesObservedXenonEvidence = (
  input: Pick<EntryInferenceMaterial, 'chartSource' | 'numericalState' | 'protocol' | 'funding'>,
  context: XenonV59CandidateNumericalContext,
) => {
  const state = input.numericalState
  if (!isObservedState(state)) return false
  const { session, candidate, webullContext, macro } = state
  const { bars, symbol, windowEndAt } = input.chartSource
  const { observedAt } = session
  const endMs = Date.parse(windowEndAt)
  const observedMs = Date.parse(observedAt)
  const { side, originatingMinute, signalMinute, featureInputs } = context
  const last = bars.at(-1)!
  if (
    candidate.symbol !== symbol ||
    session.completedBarWindowEndsAt !== windowEndAt ||
    session.completedBarWindowAgeMs !== observedMs - endMs ||
    jevSignalWindowEndMs(observedMs, input.protocol) !== endMs ||
    equityFeatureSegmentStartMs(endMs - 1) !== endMs - (signalMinute + 1) * 60_000 ||
    originatingMinute > signalMinute ||
    signalMinute - originatingMinute > 2 ||
    context.lookbackEndMinute !== signalMinute ||
    context.lookbackStartMinute !== Math.max(0, originatingMinute - rollingXenonSchedule.lookbackMinutes) ||
    last.minuteBeforeWindowEnd !== 1 ||
    !isDeepStrictEqual(candidate.bars1m, bars) ||
    !matchesPriceWindow(candidate, bars, endMs, signalMinute) ||
    !verifyWebullEntryContext(webullContext, symbol, windowEndAt, observedAt)
  )
    return false
  const origin = bars.find((bar) => bar.minuteBeforeWindowEnd === signalMinute - originatingMinute + 1)
  const { quote } = candidate
  const bid = priceNumberToMicros(quote.bid, 'bid', 'DOWN')
  const ask = priceNumberToMicros(quote.ask, 'ask', 'UP')
  if (
    origin === undefined ||
    !Number.isFinite(origin.close) ||
    usdToMicros(origin.close).toString() !== context.originatingBarCloseMicros ||
    context.entryPriceMicros !== context.originatingBarCloseMicros ||
    featureInputs.stopBps !== context.stopBps ||
    quote.ageMs > input.protocol.maximumQuoteAgeMs ||
    quote.bid > quote.ask ||
    Result.isFailure(bid) ||
    Result.isFailure(ask) ||
    bid.success.toString() !== input.funding.bidMicros ||
    ask.success.toString() !== input.funding.askMicros ||
    featureInputs.spreadBps !== ((quote.ask - quote.bid) / ((quote.ask + quote.bid) / 2)) * 10_000 ||
    featureInputs.tobUsd !== (side === 'LONG' ? quote.ask * quote.askSize : quote.bid * quote.bidSize)
  )
    return false
  const open = signalPriceMicros(last.open, 'observed open')
  const close = signalPriceMicros(last.close, 'observed close')
  if (Result.isFailure(open) || Result.isFailure(close) || open.success <= 0n || close.success <= 0n) return false
  const iexLastBarAtMs = endMs - last.minuteBeforeWindowEnd * 60_000
  const market = marketContextForCandidate({
    side,
    symbol,
    windowEndAt,
    observedAt,
    iexLastBarAtMs,
    iexLastOpenMicros: open.success,
    iexLastCloseMicros: close.success,
    webullContext,
    macro,
  })
  const tape = tapeContextForCandidate({
    symbol,
    windowEndAt,
    observedAt,
    lastBarEventAt: new Date(iexLastBarAtMs).toISOString(),
    lastClose: last.close,
    maximumQuoteAgeMs: input.protocol.maximumQuoteAgeMs,
    session,
    candidate,
  })
  return isDeepStrictEqual(featureInputs.marketContext, market) && isDeepStrictEqual(featureInputs.tapeContext, tape)
}
