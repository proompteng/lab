import { BigDecimal, Result, Schema } from 'effect'

import type { IntradayBar } from '../market-data/intraday/model'
import {
  intradayEquityClockSession,
  intradayInstantNanos,
  isCanonicalIntradaySecond,
} from '../market-data/intraday/time'
import { TechnicalReadiness } from '../market-data/features/feature-core'
import {
  decodeTechnicalMarketFeature,
  technicalFeatureMatchesBars,
  type TechnicalMarketFeature,
} from '../market-data/features/technical-contract'
import { isUtcSourceTimestamp } from '../schemas'

const Relation = Schema.Literals(['ABOVE', 'BELOW', 'AT', 'UNAVAILABLE'])
export const ObservedMarketSchema = Schema.Struct({
  minuteBars: Schema.Literals(['COMPLETE', 'GAPS']),
  closeVsFiveMinuteVwap: Relation,
  closeVsBollingerBands: Schema.Literals(['ABOVE', 'BELOW', 'INSIDE', 'UNAVAILABLE']),
  fastVsSlowEma: Relation,
  macdVsSignal: Relation,
})

type Scalar = TechnicalMarketFeature['material']['values']['ema12PriceMicros']
const read = (scalar?: Scalar) =>
  scalar?.status === TechnicalReadiness.Ready && scalar.value !== null ? BigInt(scalar.value) : null

const compare = (left: bigint | null, right: bigint | null): typeof Relation.Type => {
  if (left === null || right === null) return 'UNAVAILABLE'
  return left > right ? 'ABOVE' : left < right ? 'BELOW' : 'AT'
}

const parseUtcNanos = (value: string): bigint | null => {
  if (!isUtcSourceTimestamp(value)) return null
  if (!isCanonicalIntradaySecond(value.slice(0, 19))) return null
  return intradayInstantNanos(value)
}

const barCloseToMicros = (value: number): bigint | null => {
  if (!Number.isFinite(value) || value <= 0) return null
  const rounded = BigDecimal.round(BigDecimal.fromNumberUnsafe(value), { scale: 6, mode: 'half-ceil' })
  const micros = BigDecimal.scale(rounded, 6).value
  return micros > 0n ? micros : null
}

/** Compare only values from the verified feature window attached to this decision. */
export const observedMarketForCandidate = (input: {
  readonly technical: TechnicalMarketFeature | undefined
  readonly technicalAvailableAtMs?: number | undefined
  readonly symbol: string
  readonly sessionDate?: string | undefined
  readonly windowStartMs?: number | undefined
  readonly windowEndMs: number
  readonly observedAt?: string | undefined
  readonly observedAtMs: number
  readonly lastBarAtMs: number
  readonly lastCloseMicros: bigint
  readonly hasMinuteGaps: boolean
  readonly bars?: readonly IntradayBar[] | undefined
}): typeof ObservedMarketSchema.Type => {
  const unavailable = (minuteBars: 'COMPLETE' | 'GAPS'): typeof ObservedMarketSchema.Type => ({
    minuteBars,
    closeVsFiveMinuteVwap: 'UNAVAILABLE',
    closeVsBollingerBands: 'UNAVAILABLE',
    fastVsSlowEma: 'UNAVAILABLE',
    macdVsSignal: 'UNAVAILABLE',
  })
  const { technical, windowEndMs, lastCloseMicros } = input
  if (
    technical === undefined ||
    !Number.isSafeInteger(windowEndMs) ||
    !Number.isSafeInteger(input.observedAtMs) ||
    !Number.isSafeInteger(input.lastBarAtMs) ||
    windowEndMs % 60_000 !== 0 ||
    input.lastBarAtMs % 60_000 !== 0 ||
    input.lastBarAtMs + 60_000 !== windowEndMs ||
    input.observedAtMs < windowEndMs ||
    lastCloseMicros <= 0n
  ) {
    return unavailable(input.hasMinuteGaps ? 'GAPS' : 'COMPLETE')
  }
  const observedAtNanos =
    input.observedAt !== undefined ? parseUtcNanos(input.observedAt) : BigInt(input.observedAtMs) * 1_000_000n
  if (
    observedAtNanos === null ||
    (input.observedAt !== undefined && Number(observedAtNanos / 1_000_000n) !== input.observedAtMs)
  ) {
    return unavailable(input.hasMinuteGaps ? 'GAPS' : 'COMPLETE')
  }
  const decoded = decodeTechnicalMarketFeature(technical)
  if (Result.isFailure(decoded)) return unavailable(input.hasMinuteGaps ? 'GAPS' : 'COMPLETE')
  const verified = decoded.success
  if (
    verified.material.symbol !== input.symbol ||
    verified.material.windowEndMs !== windowEndMs ||
    (input.sessionDate !== undefined && verified.material.sessionDate !== input.sessionDate) ||
    (input.windowStartMs !== undefined && verified.material.windowStartMs !== input.windowStartMs) ||
    verified.computedAtMs > input.observedAtMs ||
    (input.technicalAvailableAtMs !== undefined &&
      (!Number.isSafeInteger(input.technicalAvailableAtMs) || input.technicalAvailableAtMs > input.observedAtMs))
  ) {
    return unavailable(input.hasMinuteGaps ? 'GAPS' : 'COMPLETE')
  }
  if (verified.material.inputs.some((ref) => BigInt(ref.ingestionTimeNanos) > observedAtNanos)) {
    return unavailable(input.hasMinuteGaps ? 'GAPS' : 'COMPLETE')
  }
  let effectiveMinuteGaps = input.hasMinuteGaps
  if (input.bars !== undefined) {
    const matchWindowStartMs = input.windowStartMs ?? verified.material.windowStartMs
    const lastBarNanos = BigInt(input.lastBarAtMs) * 1_000_000n
    let lastBar: IntradayBar | undefined
    for (const bar of input.bars) {
      const eventNanos = parseUtcNanos(bar.eventAt)
      const ingestedNanos = parseUtcNanos(bar.ingestedAt)
      if (
        bar.symbol !== input.symbol ||
        !bar.final ||
        eventNanos === null ||
        ingestedNanos === null ||
        bar.marketSession !== intradayEquityClockSession(bar.eventAt) ||
        ingestedNanos > observedAtNanos
      ) {
        return unavailable(input.hasMinuteGaps ? 'GAPS' : 'COMPLETE')
      }
      if (eventNanos === lastBarNanos) lastBar = bar
    }
    const matched = technicalFeatureMatchesBars(verified, input.bars, matchWindowStartMs)
    if (Result.isFailure(matched) || !matched.success) {
      return unavailable(input.hasMinuteGaps ? 'GAPS' : 'COMPLETE')
    }
    if (lastBar === undefined || barCloseToMicros(lastBar.close) !== lastCloseMicros) {
      return unavailable(input.hasMinuteGaps ? 'GAPS' : 'COMPLETE')
    }
    const expectedBars = (windowEndMs - verified.material.windowStartMs) / 60_000
    effectiveMinuteGaps = input.hasMinuteGaps || input.bars.length !== expectedBars
  }
  const values = verified.material.values
  const lower = read(values.bollingerLowerPriceMicros)
  const middle = read(values.bollingerMiddlePriceMicros)
  const upper = read(values.bollingerUpperPriceMicros)
  return {
    minuteBars: effectiveMinuteGaps ? 'GAPS' : 'COMPLETE',
    closeVsFiveMinuteVwap: compare(lastCloseMicros, read(values.vwap5mPriceMicros)),
    closeVsBollingerBands:
      lower === null || middle === null || upper === null || lower > middle || middle > upper
        ? 'UNAVAILABLE'
        : lastCloseMicros < lower
          ? 'BELOW'
          : lastCloseMicros > upper
            ? 'ABOVE'
            : 'INSIDE',
    fastVsSlowEma: effectiveMinuteGaps
      ? 'UNAVAILABLE'
      : compare(read(values.ema12PriceMicros), read(values.ema26PriceMicros)),
    macdVsSignal: effectiveMinuteGaps
      ? 'UNAVAILABLE'
      : compare(read(values.macdPriceMicros), read(values.macdSignalPriceMicros)),
  }
}
