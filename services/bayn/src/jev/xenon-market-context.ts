import { BigDecimal, Option, Result, Schema } from 'effect'

import {
  decodeTechnicalMarketFeature,
  technicalFeatureMatchesBars,
  TechnicalReadiness,
  type TechnicalMarketFeature,
} from '../market-data/features/technical-contract'
import type { IntradayBar } from '../market-data/intraday/model'
import { compareIntradayInstants, intradayEquityClockSession, millisecondsAsNanos } from '../market-data/intraday/time'
import { WebullSession } from '../market-data/webull-contract'
import { strictParseOptions, UtcInstantSchema } from '../schemas'
import { parseUtcMillis } from '../time'
import { neutralFallbackCrossAssetLeadLagPolicy } from './cross-asset-alpha-signal'
import { matchesObservedIexSource, signalPriceMicros, type IexSource } from './signal-window'
import { equityMacroContext, MacroContextSchema, type MacroContext } from './v47-equity-policy'
import { WebullEntryContextSchema, verifyWebullEntryContext } from './webull-entry-context'
import { parseUtcNanos, type ObservedMarket } from './xenon-observed-market'

export const WEBULL_IEX_CLOSE_ALIGNED_MAX_BPS = 5n
export const BENCHMARK_SESSION_VWAP_NEUTRAL_BAND_BPS = 5n
export const XENON_BENCHMARK_TECHNICAL_EVIDENCE_SCHEMA_VERSION = 'bayn.xenon-benchmark-technical-evidence.v1' as const

const BPS_SCALE_BD = BigDecimal.make(10_000n, 0)
const ALIGNED_MAX_BPS_BD = BigDecimal.make(WEBULL_IEX_CLOSE_ALIGNED_MAX_BPS, 0)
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

export type XenonMarketContext = typeof MarketContextSchema.Type

export const UNAVAILABLE_MARKET_CONTEXT: XenonMarketContext = Object.freeze({
  webullBarDirection: 'UNAVAILABLE',
  webullCloseVsIex: 'UNAVAILABLE',
  webullBarAgreement: 'UNAVAILABLE',
  benchmarkRegime: 'UNAVAILABLE',
})

const positiveIntString = Schema.String.check(Schema.isPattern(/^[1-9][0-9]*$/))

export const BenchmarkTechnicalEvidenceSchema = Schema.Struct({
  schemaVersion: Schema.Literal(XENON_BENCHMARK_TECHNICAL_EVIDENCE_SCHEMA_VERSION),
  symbol: Schema.Literal('SPY'),
  windowStartAt: UtcInstantSchema,
  windowEndAt: UtcInstantSchema,
  availability: Schema.Literals(['RECORDED', 'UNAVAILABLE']),
  lastCloseMicros: Schema.NullOr(positiveIntString),
  vwapSessionPriceMicros: Schema.NullOr(positiveIntString),
  vwapSessionStatus: Schema.NullOr(Schema.Enum(TechnicalReadiness)),
})

export type BenchmarkTechnicalEvidence = typeof BenchmarkTechnicalEvidenceSchema.Type

const decodeBenchmarkTechnicalEvidence = Schema.decodeUnknownResult(
  BenchmarkTechnicalEvidenceSchema,
  strictParseOptions,
)

export const BenchmarkSessionVwapDirectionSchema = Schema.Literals(['FAVORABLE', 'AT_VWAP', 'ADVERSE', 'UNAVAILABLE'])
export const CandidateVsBenchmarkVwapAlignmentSchema = Schema.Literals([
  'BOTH_FAVORABLE',
  'CANDIDATE_FAVORABLE_BENCHMARK_ADVERSE',
  'CANDIDATE_ADVERSE_BENCHMARK_FAVORABLE',
  'BOTH_ADVERSE',
  'MIXED_AT_VWAP',
  'UNAVAILABLE',
])

export const MarketContextWithBenchmarkTechnicalSchema = Schema.Struct({
  webullBarDirection: WebullBarDirectionSchema,
  webullCloseVsIex: WebullCloseVsIexSchema,
  webullBarAgreement: WebullBarAgreementSchema,
  benchmarkRegime: BenchmarkRegimeSchema,
  benchmarkSessionVwapDirection: BenchmarkSessionVwapDirectionSchema,
  candidateVsBenchmarkVwapAlignment: CandidateVsBenchmarkVwapAlignmentSchema,
})

export type XenonMarketContextWithBenchmarkTechnical = typeof MarketContextWithBenchmarkTechnicalSchema.Type

export const XenonMarketContextAnySchema = Schema.Union([
  MarketContextWithBenchmarkTechnicalSchema,
  MarketContextSchema,
])
export type XenonMarketContextAny = typeof XenonMarketContextAnySchema.Type

export const UNAVAILABLE_MARKET_CONTEXT_WITH_BENCHMARK_TECHNICAL: XenonMarketContextWithBenchmarkTechnical =
  Object.freeze({
    ...UNAVAILABLE_MARKET_CONTEXT,
    benchmarkSessionVwapDirection: 'UNAVAILABLE',
    candidateVsBenchmarkVwapAlignment: 'UNAVAILABLE',
  })

export const isMarketContextWithBenchmarkTechnical = (
  context: XenonMarketContextAny,
): context is XenonMarketContextWithBenchmarkTechnical => 'benchmarkSessionVwapDirection' in context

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

export const isObservedWebullContext = (
  context: unknown,
  symbol: string,
  windowEndAt: string,
  observedAt: string | undefined,
): context is typeof WebullEntryContextSchema.Type =>
  isWebullEntryContext(context) &&
  (context === null ||
    (observedAt !== undefined &&
      verifyWebullEntryContext(context, symbol, windowEndAt, observedAt) &&
      compareIntradayInstants(context.receivedAt, windowEndAt) >= 0 &&
      compareIntradayInstants(context.receivedAt, observedAt) <= 0))

const usableRegularWebullBar = (
  webullContext: unknown,
  symbol: string,
  windowEndAt: string,
  observedAt: string | undefined,
): { readonly open: BigDecimal.BigDecimal; readonly close: BigDecimal.BigDecimal } | undefined => {
  if (
    !isObservedWebullContext(webullContext, symbol, windowEndAt, observedAt) ||
    webullContext?.session !== WebullSession.Regular
  )
    return undefined
  const open = parsePositiveDecimal(webullContext.open)
  const close = parsePositiveDecimal(webullContext.close)
  const volume = parsePositiveDecimal(webullContext.volume)
  if (open === undefined || close === undefined || volume === undefined) return undefined
  return { open, close }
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
  const webull = usableRegularWebullBar(input.webullContext, input.symbol, input.windowEndAt, input.observedAt)
  if (webull === undefined) {
    return {
      webullBarDirection: 'UNAVAILABLE',
      webullCloseVsIex: 'UNAVAILABLE',
      webullBarAgreement: 'UNAVAILABLE',
      benchmarkRegime,
    }
  }
  const webullOwnSign = ownBarSign(webull.open, webull.close)
  const webullBarDirection = directionFromSign(webullOwnSign, input.side)
  const windowEndMs = parseUtcMillis(input.windowEndAt)
  const hasContemporaneousIex =
    windowEndMs !== undefined &&
    Number.isSafeInteger(input.iexLastBarAtMs) &&
    input.iexLastBarAtMs + 60_000 === windowEndMs &&
    input.iexLastOpenMicros > 0n &&
    input.iexLastCloseMicros > 0n &&
    (input.iexLastVolume === undefined || (Number.isFinite(input.iexLastVolume) && input.iexLastVolume > 0))
  if (!hasContemporaneousIex) {
    return {
      webullBarDirection,
      webullCloseVsIex: 'UNAVAILABLE',
      webullBarAgreement: 'UNAVAILABLE',
      benchmarkRegime,
    }
  }
  const iexClose = BigDecimal.make(input.iexLastCloseMicros, 6)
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

export const verifyBenchmarkTechnicalEvidence = (
  raw: unknown,
  expected: { readonly windowStartAt: string; readonly windowEndAt: string },
): BenchmarkTechnicalEvidence | undefined => {
  const decoded = decodeBenchmarkTechnicalEvidence(raw)
  if (Result.isFailure(decoded)) return undefined
  const evidence = decoded.success
  if (evidence.windowStartAt !== expected.windowStartAt || evidence.windowEndAt !== expected.windowEndAt) {
    return undefined
  }
  if (evidence.availability === 'UNAVAILABLE') {
    return evidence.lastCloseMicros === null &&
      evidence.vwapSessionPriceMicros === null &&
      evidence.vwapSessionStatus === null
      ? evidence
      : undefined
  }
  if (evidence.lastCloseMicros === null || evidence.vwapSessionStatus === null) return undefined
  const isReady = evidence.vwapSessionStatus === TechnicalReadiness.Ready
  if (isReady !== (evidence.vwapSessionPriceMicros !== null)) return undefined
  return evidence
}

export interface ObservedBenchmarkTechnicalEvidenceInput {
  readonly bars: readonly IntradayBar[]
  readonly source: IexSource
  readonly eligibleSymbols: ReadonlySet<string>
  readonly excludedSymbols: ReadonlySet<string>
  readonly sessionDate: string
  readonly sessionOpenAt: string
  readonly sessionCloseAt: string
  readonly rangeEndAt: string
  readonly observedAt: string
  readonly technical: TechnicalMarketFeature | undefined
  readonly technicalAvailableAtMs: number | undefined
}

const unavailableBenchmarkTechnical = (windowStartAt: string, windowEndAt: string): BenchmarkTechnicalEvidence => ({
  schemaVersion: XENON_BENCHMARK_TECHNICAL_EVIDENCE_SCHEMA_VERSION,
  symbol: 'SPY',
  windowStartAt,
  windowEndAt,
  availability: 'UNAVAILABLE',
  lastCloseMicros: null,
  vwapSessionPriceMicros: null,
  vwapSessionStatus: null,
})

/**
 * Extracts verified, exact-window optional SPY session-VWAP technical evidence.
 * Fails closed to `UNAVAILABLE` on any missing, late, gapped, mismatched, foreign-universe,
 * duplicate, or corrupt SPY input without affecting candidate eligibility.
 */
export const extractObservedBenchmarkTechnicalEvidence = (
  input: ObservedBenchmarkTechnicalEvidenceInput,
): BenchmarkTechnicalEvidence => {
  const unavailable = () => unavailableBenchmarkTechnical(input.sessionOpenAt, input.rangeEndAt)
  const { benchmarkSymbol, barDurationMs } = neutralFallbackCrossAssetLeadLagPolicy
  if (
    !input.eligibleSymbols.has(benchmarkSymbol) ||
    input.excludedSymbols.has(benchmarkSymbol) ||
    input.technical === undefined
  ) {
    return unavailable()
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
    rangeEndNanos % barDurationNanos !== 0n ||
    openNanos % barDurationNanos !== 0n ||
    rangeEndNanos <= openNanos ||
    rangeEndNanos > closeNanos ||
    observedNanos < rangeEndNanos
  ) {
    return unavailable()
  }
  const openMs = Number(openNanos / 1_000_000n)
  const rangeEndMs = Number(rangeEndNanos / 1_000_000n)
  const observedMs = Number(observedNanos / 1_000_000n)
  if (
    input.technicalAvailableAtMs !== undefined &&
    (!Number.isSafeInteger(input.technicalAvailableAtMs) || input.technicalAvailableAtMs > observedMs)
  ) {
    return unavailable()
  }
  const decoded = decodeTechnicalMarketFeature(input.technical)
  if (Result.isFailure(decoded)) return unavailable()
  const verified = decoded.success
  if (
    verified.material.symbol !== benchmarkSymbol ||
    verified.material.sessionDate !== input.sessionDate ||
    verified.material.windowStartMs !== openMs ||
    verified.material.windowEndMs !== rangeEndMs ||
    verified.material.universeId !== input.source.universeId ||
    verified.material.universeSymbolHash !== input.source.universeSymbolHash ||
    verified.material.feed !== input.source.feed ||
    verified.material.delayClass !== input.source.delayClass ||
    verified.computedAtMs > observedMs ||
    verified.material.inputs.some((ref) => BigInt(ref.ingestionTimeNanos) > observedNanos)
  ) {
    return unavailable()
  }
  const spyBarsByMinute = new Map<bigint, IntradayBar>()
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
      eventNanos % barDurationNanos !== 0n ||
      bar.marketSession !== intradayEquityClockSession(bar.eventAt)
    ) {
      continue
    }
    if (spyBarsByMinute.has(eventNanos)) return unavailable()
    spyBarsByMinute.set(eventNanos, bar)
  }
  const orderedSpyBars = [...spyBarsByMinute.entries()]
    .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([, bar]) => bar)
  const lastBar = spyBarsByMinute.get(rangeEndNanos - barDurationNanos)
  if (orderedSpyBars.length === 0 || lastBar === undefined) return unavailable()
  const matched = technicalFeatureMatchesBars(verified, orderedSpyBars, openMs)
  if (Result.isFailure(matched) || !matched.success) return unavailable()
  const lastClose = signalPriceMicros(lastBar.close, 'SPY close')
  if (Result.isFailure(lastClose) || lastClose.success <= 0n) return unavailable()
  const expectedMinutes = Number((rangeEndNanos - openNanos) / barDurationNanos)
  const spyHasGaps = orderedSpyBars.length !== expectedMinutes
  const vwapSession = verified.material.values.vwapSessionPriceMicros
  if (
    !spyHasGaps &&
    vwapSession.status === TechnicalReadiness.Ready &&
    vwapSession.value !== null &&
    /^[1-9][0-9]*$/.test(vwapSession.value)
  ) {
    return {
      schemaVersion: XENON_BENCHMARK_TECHNICAL_EVIDENCE_SCHEMA_VERSION,
      symbol: 'SPY',
      windowStartAt: input.sessionOpenAt,
      windowEndAt: input.rangeEndAt,
      availability: 'RECORDED',
      lastCloseMicros: lastClose.success.toString(),
      vwapSessionPriceMicros: vwapSession.value,
      vwapSessionStatus: TechnicalReadiness.Ready,
    }
  }
  return {
    schemaVersion: XENON_BENCHMARK_TECHNICAL_EVIDENCE_SCHEMA_VERSION,
    symbol: 'SPY',
    windowStartAt: input.sessionOpenAt,
    windowEndAt: input.rangeEndAt,
    availability: 'RECORDED',
    lastCloseMicros: lastClose.success.toString(),
    vwapSessionPriceMicros: null,
    vwapSessionStatus: spyHasGaps ? TechnicalReadiness.Gap : vwapSession.status,
  }
}

const directionalUnitFor = (sign: -1 | 0 | 1, side: 'LONG' | 'SHORT'): -1 | 0 | 1 => {
  if (sign === 0) return 0
  return side === 'LONG' ? sign : (-sign as -1 | 1)
}

const candidateVwapSign = (value: ObservedMarket['closeVsSessionVwap'] | undefined): -1 | 0 | 1 | undefined => {
  switch (value) {
    case 'SLIGHTLY_ABOVE':
    case 'ABOVE':
    case 'FAR_ABOVE':
      return 1
    case 'SLIGHTLY_BELOW':
    case 'BELOW':
    case 'FAR_BELOW':
      return -1
    case 'AT':
      return 0
    default:
      return undefined
  }
}

export const marketContextWithBenchmarkTechnicalForCandidate = (
  input: XenonMarketContextInput & {
    readonly candidateCloseVsSessionVwap?: ObservedMarket['closeVsSessionVwap'] | undefined
    readonly benchmarkTechnical?: BenchmarkTechnicalEvidence | undefined
  },
): XenonMarketContextWithBenchmarkTechnical => {
  const base = marketContextForCandidate(input)
  const tech = input.benchmarkTechnical
  if (
    tech === undefined ||
    tech.availability !== 'RECORDED' ||
    tech.lastCloseMicros === null ||
    tech.vwapSessionPriceMicros === null ||
    tech.vwapSessionStatus !== TechnicalReadiness.Ready
  ) {
    return {
      ...base,
      benchmarkSessionVwapDirection: 'UNAVAILABLE',
      candidateVsBenchmarkVwapAlignment: 'UNAVAILABLE',
    }
  }
  const spyClose = BigInt(tech.lastCloseMicros)
  const spyVwap = BigInt(tech.vwapSessionPriceMicros)
  if (spyClose <= 0n || spyVwap <= 0n) {
    return {
      ...base,
      benchmarkSessionVwapDirection: 'UNAVAILABLE',
      candidateVsBenchmarkVwapAlignment: 'UNAVAILABLE',
    }
  }
  const delta = spyClose - spyVwap
  const absDelta = delta < 0n ? -delta : delta
  const spyRawSign: -1 | 0 | 1 =
    absDelta * 10_000n <= BENCHMARK_SESSION_VWAP_NEUTRAL_BAND_BPS * spyVwap ? 0 : delta > 0n ? 1 : -1
  const spyDir = directionalUnitFor(spyRawSign, input.side)
  const benchmarkSessionVwapDirection: XenonMarketContextWithBenchmarkTechnical['benchmarkSessionVwapDirection'] =
    spyDir === 0 ? 'AT_VWAP' : spyDir > 0 ? 'FAVORABLE' : 'ADVERSE'
  const candRaw = candidateVwapSign(input.candidateCloseVsSessionVwap)
  if (candRaw === undefined) {
    return {
      ...base,
      benchmarkSessionVwapDirection,
      candidateVsBenchmarkVwapAlignment: 'UNAVAILABLE',
    }
  }
  const candDir = directionalUnitFor(candRaw, input.side)
  const candidateVsBenchmarkVwapAlignment: XenonMarketContextWithBenchmarkTechnical['candidateVsBenchmarkVwapAlignment'] =
    candDir === 0 || spyDir === 0
      ? 'MIXED_AT_VWAP'
      : candDir === 1 && spyDir === 1
        ? 'BOTH_FAVORABLE'
        : candDir === 1 && spyDir === -1
          ? 'CANDIDATE_FAVORABLE_BENCHMARK_ADVERSE'
          : candDir === -1 && spyDir === 1
            ? 'CANDIDATE_ADVERSE_BENCHMARK_FAVORABLE'
            : 'BOTH_ADVERSE'
  return {
    ...base,
    benchmarkSessionVwapDirection,
    candidateVsBenchmarkVwapAlignment,
  }
}
