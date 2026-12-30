import { BigDecimal, Option, Result, Schema } from 'effect'

import { intradayEquityClockSession, millisecondsAsNanos } from '../market-data/intraday/time'
import { WebullSession } from '../market-data/webull-contract'
import { parseUtcMillis } from '../time'
import { neutralFallbackCrossAssetLeadLagPolicy } from './cross-asset-alpha-signal'
import { matchesObservedIexSource, signalPriceMicros, type IexSource } from './signal-window'
import { equityMacroContext, MacroContextSchema, type MacroContext } from './v47-equity-policy'
import { WebullEntryContextSchema, verifyWebullEntryContext } from './webull-entry-context'
import { maximumUnverifiedGap, type PriorSessionPricesSchema } from './xenon-history'
import { parseUtcNanos } from './xenon-observed-market'

export const WEBULL_IEX_CLOSE_ALIGNED_MAX_BPS = 5n
export const WEBULL_IEX_MAX_UNVERIFIED_PRICE_GAP_BPS = 2_000n

const BPS_SCALE_BD = BigDecimal.make(10_000n, 0)
const ALIGNED_MAX_BPS_BD = BigDecimal.make(WEBULL_IEX_CLOSE_ALIGNED_MAX_BPS, 0)
const MAX_UNVERIFIED_PRICE_GAP_BPS_BD = BigDecimal.make(WEBULL_IEX_MAX_UNVERIFIED_PRICE_GAP_BPS, 0)
const ZERO_BD = BigDecimal.make(0n, 0)

const WebullBarDirectionSchema = Schema.Literals(['FAVORABLE', 'FLAT', 'ADVERSE', 'UNAVAILABLE'])
const WebullCloseVsIexSchema = Schema.Literals(['ALIGNED', 'FAVORABLE_DIVERGENCE', 'ADVERSE_DIVERGENCE', 'UNAVAILABLE'])
const WebullBarAgreementSchema = Schema.Literals(['AGREES', 'MIXED', 'OPPOSES', 'UNAVAILABLE'])
const BenchmarkRegimeSchema = Schema.Literals([
  'STRONG_TAILWIND',
  'MILD_TAILWIND',
  'NEUTRAL',
  'MILD_HEADWIND',
  'STRONG_HEADWIND',
  'UNAVAILABLE',
])

export const MarketContextSchema = Schema.Struct({
  webullBarDirection: WebullBarDirectionSchema,
  webullCloseVsIex: WebullCloseVsIexSchema,
  webullBarAgreement: WebullBarAgreementSchema,
  benchmarkRegime: BenchmarkRegimeSchema,
})

export const SessionMarketContextSchema = Schema.Struct({
  ...MarketContextSchema.fields,
  overnightVsPriorIntraday: Schema.optionalKey(Schema.Literals(['HIGHER', 'LOWER', 'EQUAL'])),
})
export type XenonMarketContext = typeof SessionMarketContextSchema.Type

// Compare today's gap with the prior session's open-to-close return. Cross
// multiplication preserves the sign without a floating-point threshold. Both
// returns have the same positive range normalizer, which cancels.
export const sessionMarketContext = (
  market: XenonMarketContext,
  prior: typeof PriorSessionPricesSchema.Type | undefined,
  opening: { readonly open: number; readonly volume: number; readonly minuteBeforeWindowEnd: number } | undefined,
  signalMinute: number,
  sessionDate: string,
): XenonMarketContext => {
  if (
    prior === undefined ||
    prior.sessionDate >= sessionDate ||
    opening === undefined ||
    opening.minuteBeforeWindowEnd !== signalMinute + 1 ||
    opening.volume <= 0 ||
    Math.abs(opening.open - prior.close) >= prior.close * maximumUnverifiedGap ||
    Math.abs(prior.close - prior.open) >= prior.open * maximumUnverifiedGap
  )
    return market
  const current = signalPriceMicros(opening.open, 'observed session open')
  const open = signalPriceMicros(prior.open, 'prior regular open')
  const close = signalPriceMicros(prior.close, 'prior regular close')
  if (
    Result.isFailure(current) ||
    Result.isFailure(open) ||
    Result.isFailure(close) ||
    current.success <= 0n ||
    open.success <= 0n ||
    close.success <= 0n
  )
    return market
  const delta = current.success * open.success - close.success * close.success
  return { ...market, overnightVsPriorIntraday: delta > 0n ? 'HIGHER' : delta < 0n ? 'LOWER' : 'EQUAL' }
}

export interface XenonMarketContextInput {
  readonly side: 'LONG' | 'SHORT'
  readonly symbol: string
  readonly windowEndAt: string
  readonly observedAt: string | undefined
  readonly iexLastBarAtMs: number
  readonly iexLastOpenMicros: bigint
  readonly iexLastCloseMicros: bigint
  readonly iexLastVolume?: number
  readonly webullContext: unknown
  readonly macro: unknown
}

export interface ObservedMacroBar extends IexSource {
  readonly provider: string
  readonly symbol: string
  readonly eventAt: string
  readonly close: number
  readonly final: boolean
  readonly ingestedAt: string
  readonly marketSession: string
}

export interface ObservedEquityMacroContextInput {
  readonly bars: readonly ObservedMacroBar[]
  readonly source: IexSource
  readonly eligibleSymbols: ReadonlySet<string>
  readonly excludedSymbols: ReadonlySet<string>
  readonly sessionOpenAt: string
  readonly sessionCloseAt: string
  readonly rangeEndAt: string
  readonly observedAt: string
  readonly minimumWatermarkLagMs: number
}

const UNAVAILABLE_MACRO_CONTEXT: MacroContext = Object.freeze({
  long: Object.freeze({ regime: 'BENCHMARK_UNAVAILABLE', multiplierBps: 10_000 }),
  short: Object.freeze({ regime: 'BENCHMARK_UNAVAILABLE', multiplierBps: 10_000 }),
})

const isWebullEntryContext = Schema.is(WebullEntryContextSchema)
const isMacroContext = Schema.is(MacroContextSchema)

const parsePositiveDecimal = (raw: string): BigDecimal.BigDecimal | undefined => {
  const parsed = BigDecimal.fromString(raw)
  return Option.isSome(parsed) && BigDecimal.isPositive(parsed.value) ? parsed.value : undefined
}

const isPriceScaleComparable = (left: BigDecimal.BigDecimal, right: BigDecimal.BigDecimal): boolean => {
  const larger = BigDecimal.isGreaterThanOrEqualTo(left, right) ? left : right
  const smaller = BigDecimal.isGreaterThanOrEqualTo(left, right) ? right : left
  const diff = BigDecimal.subtract(larger, smaller)
  return BigDecimal.isLessThan(
    BigDecimal.multiply(diff, BPS_SCALE_BD),
    BigDecimal.multiply(MAX_UNVERIFIED_PRICE_GAP_BPS_BD, larger),
  )
}

export const isObservedWebullContext = (
  context: unknown,
  symbol: string,
  windowEndAt: string,
  observedAt: string | undefined,
): context is typeof WebullEntryContextSchema.Type =>
  isWebullEntryContext(context) &&
  (context === null || (observedAt !== undefined && verifyWebullEntryContext(context, symbol, windowEndAt, observedAt)))

const usableRegularWebullBar = (
  webullContext: unknown,
  symbol: string,
  windowEndAt: string,
  observedAt: string | undefined,
):
  | {
      readonly open: BigDecimal.BigDecimal
      readonly high: BigDecimal.BigDecimal
      readonly low: BigDecimal.BigDecimal
      readonly close: BigDecimal.BigDecimal
    }
  | undefined => {
  if (
    !isObservedWebullContext(webullContext, symbol, windowEndAt, observedAt) ||
    webullContext?.session !== WebullSession.Regular ||
    intradayEquityClockSession(webullContext.windowStartAt) !== 'regular'
  )
    return undefined
  const open = parsePositiveDecimal(webullContext.open)
  const high = parsePositiveDecimal(webullContext.high)
  const low = parsePositiveDecimal(webullContext.low)
  const close = parsePositiveDecimal(webullContext.close)
  const volume = parsePositiveDecimal(webullContext.volume)
  if (
    open === undefined ||
    high === undefined ||
    low === undefined ||
    close === undefined ||
    volume === undefined ||
    !isPriceScaleComparable(low, high)
  )
    return undefined
  return { open, high, low, close }
}

const ownBarSign = (open: BigDecimal.BigDecimal, close: BigDecimal.BigDecimal): -1 | 0 | 1 =>
  BigDecimal.isGreaterThan(close, open) ? 1 : BigDecimal.isLessThan(close, open) ? -1 : 0

const directionFromSign = (sign: -1 | 0 | 1, side: 'LONG' | 'SHORT'): 'FAVORABLE' | 'FLAT' | 'ADVERSE' => {
  if (sign === 0) return 'FLAT'
  const favorable = side === 'LONG' ? sign > 0 : sign < 0
  return favorable ? 'FAVORABLE' : 'ADVERSE'
}

const benchmarkRegimeForSide = (macro: unknown, side: 'LONG' | 'SHORT'): XenonMarketContext['benchmarkRegime'] => {
  if (!isMacroContext(macro)) return 'UNAVAILABLE'
  const regime = side === 'LONG' ? macro.long.regime : macro.short.regime
  return regime === 'BENCHMARK_UNAVAILABLE' ? 'UNAVAILABLE' : regime
}

/**
 * Derives causal observed SPY macro context anchored strictly to the exact regular-session
 * endpoints (`rangeEndAt - 1m` and `rangeEndAt - (1 + lookbackBars)m`) under the existing
 * lead-lag policy, failing closed to `BENCHMARK_UNAVAILABLE` on stale, gapped, out-of-session,
 * foreign-universe, late-ingested, or duplicate SPY bars.
 */
export const observedEquityMacroContext = (input: ObservedEquityMacroContextInput): MacroContext => {
  const { benchmarkSymbol, barDurationMs, lookbackBars } = neutralFallbackCrossAssetLeadLagPolicy
  if (!input.eligibleSymbols.has(benchmarkSymbol) || input.excludedSymbols.has(benchmarkSymbol)) {
    return UNAVAILABLE_MACRO_CONTEXT
  }
  const openNanos = parseUtcNanos(input.sessionOpenAt)
  const closeNanos = parseUtcNanos(input.sessionCloseAt)
  const rangeEndNanos = parseUtcNanos(input.rangeEndAt)
  const observedNanos = parseUtcNanos(input.observedAt)
  const barDurationNanos = millisecondsAsNanos(barDurationMs)
  if (
    openNanos === null ||
    closeNanos === null ||
    rangeEndNanos === null ||
    observedNanos === null ||
    !Number.isSafeInteger(input.minimumWatermarkLagMs) ||
    input.minimumWatermarkLagMs < 0 ||
    rangeEndNanos % barDurationNanos !== 0n ||
    rangeEndNanos <= openNanos ||
    rangeEndNanos > closeNanos ||
    observedNanos < rangeEndNanos
  ) {
    return UNAVAILABLE_MACRO_CONTEXT
  }
  const observedMs = Number(observedNanos / 1_000_000n)
  const rangeEndMs = Number(rangeEndNanos / 1_000_000n)
  if (Math.floor((observedMs - input.minimumWatermarkLagMs) / barDurationMs) * barDurationMs !== rangeEndMs) {
    return UNAVAILABLE_MACRO_CONTEXT
  }
  const endBarNanos = rangeEndNanos - barDurationNanos
  const startBarNanos = endBarNanos - BigInt(lookbackBars) * barDurationNanos
  if (startBarNanos < openNanos || endBarNanos < openNanos) return UNAVAILABLE_MACRO_CONTEXT

  const seenMinutes = new Set<bigint>()
  let startBar: { readonly symbol: string; readonly barStartAt: string; readonly closePriceMicros: string } | undefined
  let endBar: { readonly symbol: string; readonly barStartAt: string; readonly closePriceMicros: string } | undefined
  for (const bar of input.bars) {
    if (
      bar.symbol !== benchmarkSymbol ||
      !bar.final ||
      bar.marketSession !== 'regular' ||
      !matchesObservedIexSource(bar, input.source)
    ) {
      continue
    }
    const eventNanos = parseUtcNanos(bar.eventAt)
    const ingestedNanos = parseUtcNanos(bar.ingestedAt)
    if (
      eventNanos === null ||
      ingestedNanos === null ||
      ingestedNanos > observedNanos ||
      eventNanos < openNanos ||
      eventNanos >= rangeEndNanos ||
      eventNanos % barDurationNanos !== 0n
    ) {
      continue
    }
    if (seenMinutes.has(eventNanos)) return UNAVAILABLE_MACRO_CONTEXT
    seenMinutes.add(eventNanos)
    if (eventNanos === startBarNanos || eventNanos === endBarNanos) {
      const close = signalPriceMicros(bar.close, 'SPY close')
      if (Result.isFailure(close) || close.success <= 0n) return UNAVAILABLE_MACRO_CONTEXT
      const anchor = {
        symbol: bar.symbol,
        barStartAt: bar.eventAt,
        closePriceMicros: close.success.toString(),
      }
      if (eventNanos === startBarNanos) startBar = anchor
      if (eventNanos === endBarNanos) endBar = anchor
    }
  }
  if (startBar === undefined || endBar === undefined) return UNAVAILABLE_MACRO_CONTEXT
  const computed = equityMacroContext([startBar, endBar], input.rangeEndAt)
  return Result.isSuccess(computed) ? computed.success : UNAVAILABLE_MACRO_CONTEXT
}

/**
 * Derives compact, direction-aware cross-market context from already validated supplemental
 * Webull Nasdaq Basic completed-minute context and matching-side causal SPY macro regime.
 * Never merges Webull prices or volume with IEX; Webull bar direction is relative to its own open.
 */
export const marketContextForCandidate = (input: XenonMarketContextInput): XenonMarketContext => {
  const benchmarkRegime = benchmarkRegimeForSide(input.macro, input.side)
  const unavailableWebull: XenonMarketContext = {
    webullBarDirection: 'UNAVAILABLE',
    webullCloseVsIex: 'UNAVAILABLE',
    webullBarAgreement: 'UNAVAILABLE',
    benchmarkRegime,
  }
  const webull = usableRegularWebullBar(input.webullContext, input.symbol, input.windowEndAt, input.observedAt)
  if (webull === undefined) return unavailableWebull
  const iexClose = input.iexLastCloseMicros > 0n ? BigDecimal.make(input.iexLastCloseMicros, 6) : undefined
  if (
    iexClose !== undefined &&
    (!isPriceScaleComparable(webull.low, iexClose) || !isPriceScaleComparable(webull.high, iexClose))
  ) {
    return unavailableWebull
  }
  const webullOwnSign = ownBarSign(webull.open, webull.close)
  const webullBarDirection = directionFromSign(webullOwnSign, input.side)
  const windowEndMs = parseUtcMillis(input.windowEndAt)
  const hasContemporaneousIex =
    windowEndMs !== undefined &&
    Number.isSafeInteger(input.iexLastBarAtMs) &&
    input.iexLastBarAtMs + 60_000 === windowEndMs &&
    input.iexLastOpenMicros > 0n &&
    iexClose !== undefined &&
    (input.iexLastVolume === undefined || (Number.isFinite(input.iexLastVolume) && input.iexLastVolume > 0))
  if (!hasContemporaneousIex) {
    return {
      webullBarDirection,
      webullCloseVsIex: 'UNAVAILABLE',
      webullBarAgreement: 'UNAVAILABLE',
      benchmarkRegime,
    }
  }
  const iexOpen = BigDecimal.make(input.iexLastOpenMicros, 6)
  if (
    !isPriceScaleComparable(iexOpen, iexClose) ||
    !isPriceScaleComparable(webull.low, iexOpen) ||
    !isPriceScaleComparable(webull.high, iexOpen)
  ) {
    return unavailableWebull
  }
  const signedDiff =
    input.side === 'LONG' ? BigDecimal.subtract(webull.close, iexClose) : BigDecimal.subtract(iexClose, webull.close)
  const scaledDiff = BigDecimal.multiply(signedDiff, BPS_SCALE_BD)
  const threshold = BigDecimal.multiply(iexClose, ALIGNED_MAX_BPS_BD)
  const webullCloseVsIex: XenonMarketContext['webullCloseVsIex'] = BigDecimal.isGreaterThan(scaledDiff, threshold)
    ? 'FAVORABLE_DIVERGENCE'
    : BigDecimal.isLessThan(scaledDiff, BigDecimal.subtract(ZERO_BD, threshold))
      ? 'ADVERSE_DIVERGENCE'
      : 'ALIGNED'
  const iexOwnSign: -1 | 0 | 1 =
    input.iexLastCloseMicros > input.iexLastOpenMicros ? 1 : input.iexLastCloseMicros < input.iexLastOpenMicros ? -1 : 0
  const webullBarAgreement: XenonMarketContext['webullBarAgreement'] =
    webullOwnSign === iexOwnSign ? 'AGREES' : webullOwnSign === -iexOwnSign ? 'OPPOSES' : 'MIXED'
  return {
    webullBarDirection,
    webullCloseVsIex,
    webullBarAgreement,
    benchmarkRegime,
  }
}
