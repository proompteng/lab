import { BigDecimal, Option, Schema } from 'effect'

import { WebullSession } from '../market-data/webull-contract'
import { parseUtcMillis } from '../time'
import { MacroContextSchema } from './v47-equity-policy'
import { WebullEntryContextSchema, verifyWebullEntryContext } from './webull-entry-context'

export const WEBULL_IEX_CLOSE_ALIGNED_MAX_BPS = 5n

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

export interface XenonMarketContextInput {
  readonly side: 'LONG' | 'SHORT'
  readonly symbol: string
  readonly windowEndAt: string
  readonly observedAt: string | undefined
  readonly iexLastBarAtMs: number
  readonly iexLastOpenMicros: bigint
  readonly iexLastCloseMicros: bigint
  readonly webullContext: unknown
  readonly macro: unknown
}

const isWebullEntryContext = Schema.is(WebullEntryContextSchema)
const isMacroContext = Schema.is(MacroContextSchema)

const parsePositiveDecimal = (raw: string): BigDecimal.BigDecimal | undefined => {
  const parsed = BigDecimal.fromString(raw)
  return Option.isSome(parsed) && BigDecimal.isPositive(parsed.value) ? parsed.value : undefined
}

const usableRegularWebullBar = (
  webullContext: unknown,
  symbol: string,
  windowEndAt: string,
  observedAt: string | undefined,
): { readonly open: BigDecimal.BigDecimal; readonly close: BigDecimal.BigDecimal } | undefined => {
  if (webullContext === null || webullContext === undefined) return undefined
  if (!isWebullEntryContext(webullContext) || webullContext === null) return undefined
  if (webullContext.session !== WebullSession.Regular) return undefined
  if (!verifyWebullEntryContext(webullContext, symbol, windowEndAt, observedAt)) return undefined
  const open = parsePositiveDecimal(webullContext.open)
  const close = parsePositiveDecimal(webullContext.close)
  if (open === undefined || close === undefined) return undefined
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
    input.iexLastCloseMicros > 0n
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

export const verifyXenonMarketContextAgainstEvidence = (input: {
  readonly marketContext: XenonMarketContext
  readonly side: 'LONG' | 'SHORT'
  readonly symbol: string
  readonly windowEndAt: string
  readonly observedAt: string | undefined
  readonly webullContext: unknown
  readonly macro: unknown
}): boolean => {
  if (input.marketContext.benchmarkRegime !== benchmarkRegimeForSide(input.macro, input.side)) return false
  const webull = usableRegularWebullBar(input.webullContext, input.symbol, input.windowEndAt, input.observedAt)
  if (webull === undefined) {
    return (
      input.marketContext.webullBarDirection === 'UNAVAILABLE' &&
      input.marketContext.webullCloseVsIex === 'UNAVAILABLE' &&
      input.marketContext.webullBarAgreement === 'UNAVAILABLE'
    )
  }
  if (input.marketContext.webullBarDirection !== directionFromSign(ownBarSign(webull.open, webull.close), input.side)) {
    return false
  }
  return (
    (input.marketContext.webullCloseVsIex === 'UNAVAILABLE') ===
    (input.marketContext.webullBarAgreement === 'UNAVAILABLE')
  )
}
