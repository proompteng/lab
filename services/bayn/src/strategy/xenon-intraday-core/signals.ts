import { quantizeInstrumentPriceMicros } from '../../broker/alpaca-price'
import type { PortfolioRiskCluster } from '../../jev/portfolio-risk-allocator'
import {
  compareObservedP2Priority,
  computeObservedAtr10Bps,
  computeObservedRawAtr10Bps,
  OBSERVED_P2_RANKING_CONFIG,
  observedSideLiquidity,
  selectObservedP2BasketLegs,
  selectObservedP2Candidates,
  type XenonExposurePreference,
  type ObservedP2ExclusionCategory,
  type ObservedP2FeeContext,
  type ObservedP2SelectionExclusion,
  type XenonObservedBarWindowStats,
  type XenonObservedP2Input,
  type XenonObservedP2Selection,
  type XenonObservedQuote,
  type XenonObservedRankedCandidate,
  type XenonObservedTechnicalCompleteness,
} from './observed-ranking'
import {
  effectiveXenonHoldMinutes,
  isRollingXenonMinute,
  resolveXenonEffectiveSizingLimits,
  rollingXenonSchedule,
  XENON_BASE_RISK_MULTIPLIER,
  type XenonEffectiveSizingLimits,
  type XenonIntradayCorePolicy,
  type XenonRiskMultiplier,
} from './policy'

export type {
  ObservedP2ExclusionCategory,
  ObservedP2FeeContext,
  ObservedP2SelectionExclusion,
  XenonObservedBarWindowStats,
  XenonObservedP2Input,
  XenonObservedQuote,
  XenonObservedTechnicalCompleteness,
}

export interface XenonOpeningCorroboration {
  readonly corroborated: boolean
  readonly effectiveHalfSpreadBps: number
  readonly effectiveLongTobUsd: number
  readonly effectiveShortTobUsd: number
  readonly source: 'IEX_NATIVE' | 'IEX_TRADE_TAPE' | 'WEBULL_NASDAQ_BASIC' | 'TRADE_AND_WEBULL' | 'UNCORROBORATED'
}

export type XenonCluster = PortfolioRiskCluster | 'OTHER'
export type XenonOrderSide = 'LONG' | 'SHORT'

export const XENON_ORDER_TAGS = Object.freeze([
  'F1_DIR_SEMI',
  'F1_DIR_ETF',
  'F1_MEGA_HEDGE',
  'F3_W1A_L',
  'F3_W1A_S',
  'F3_W1B_ETF',
  'P2_MID_SEMI',
  'P2_MID_MEGA',
  'P2_MID_ETF',
] as const)
export type XenonOrderTag = (typeof XENON_ORDER_TAGS)[number]

export const XENON_EXIT_TAGS = Object.freeze(['F3_W1B_DROP', 'P2_EXIT'] as const)
export type XenonExitTag = (typeof XENON_EXIT_TAGS)[number]

export const CENT_MICROS = 10_000n
export const USD_MICROS = 1_000_000n

/** Exact integer half-to-even division `round_half_to_even(numerator / denominator)` for bigint inputs. */
export const divRoundHalfToEven = (numerator: bigint, denominator: bigint): bigint => {
  if (denominator <= 0n) {
    throw new RangeError(`divRoundHalfToEven requires a positive denominator; received ${denominator.toString()}`)
  }
  if (numerator === 0n) return 0n
  const negative = numerator < 0n
  const absNum = negative ? -numerator : numerator
  let quotient = absNum / denominator
  const remainder = absNum % denominator
  const twiceRem = remainder * 2n
  if (twiceRem > denominator || (twiceRem === denominator && (quotient & 1n) === 1n)) {
    quotient += 1n
  }
  return negative ? -quotient : quotient
}

/** Scales a bigint micros notional by `numerator / denominator`, rounding half-to-even to exact cents (`10_000n` micros). */
export const scaleNotionalMicrosHalfToEvenToCents = (
  notionalMicros: bigint,
  numerator: bigint,
  denominator: bigint,
): bigint => {
  if (notionalMicros <= 0n || numerator <= 0n || denominator <= 0n) return 0n
  return divRoundHalfToEven(notionalMicros * numerator, denominator * CENT_MICROS) * CENT_MICROS
}

/** Scales a bigint micros notional by `numerator / denominator`, flooring to exact cents so sums never overshoot a cap. */
export const scaleNotionalMicrosFloorToCents = (
  notionalMicros: bigint,
  numerator: bigint,
  denominator: bigint,
): bigint => {
  if (notionalMicros <= 0n || numerator <= 0n || denominator <= 0n) return 0n
  return ((notionalMicros * numerator) / (denominator * CENT_MICROS)) * CENT_MICROS
}

export const usdToNotionalMicros = (notionalUsd: number): bigint => {
  if (!Number.isFinite(notionalUsd) || notionalUsd <= 0) return 0n
  return BigInt(Math.round(notionalUsd * 1_000_000))
}

export const notionalMicrosToUsd = (notionalMicros: bigint): number => Number(notionalMicros) / 1_000_000

export interface XenonSymbolMeta {
  readonly symbol: string
  readonly cluster: XenonCluster
  readonly baseHalfSpreadBps: number
  readonly tobUsd: number
  /** Must match candidateSymbols; excludes non-candidate benchmark symbols such as SPY. */
  readonly candidateSymbol?: boolean
}

export interface XenonOpenPosition {
  readonly symbol: string
  readonly side: XenonOrderSide
  readonly shares: number
  readonly markPrice: number
}

export interface XenonProtectiveBracketMicros {
  readonly entryLimitPriceMicros: bigint
  readonly stopPriceMicros: bigint
  readonly stopLimitPriceMicros: bigint
  readonly safetyTakeProfitPriceMicros: bigint | null
  readonly stopDistanceBps: number
}

export interface XenonPlannedEnterOrder {
  readonly action: 'ENTER'
  readonly symbol: string
  readonly side: XenonOrderSide
  readonly notionalUsd: number
  readonly notionalMicros: bigint
  readonly stopPrice: number
  readonly maxHoldMinutes: number
  readonly tag: XenonOrderTag
  readonly bracketMicros: XenonProtectiveBracketMicros
}

export interface XenonPlannedExitOrder {
  readonly action: 'EXIT'
  readonly symbol: string
  readonly tag: XenonExitTag
}

export type XenonPlannedOrder = XenonPlannedEnterOrder | XenonPlannedExitOrder

export interface XenonPrevDaySummary {
  readonly close: readonly (number | null)[] | null
  readonly rangeBps: readonly (number | null)[] | null
}

export interface XenonSessionStartInput {
  readonly date: string
  readonly equityUsd: number
  readonly equityMicros?: bigint
  readonly totalMinutes: number
  readonly flattenBeforeCloseMinutes: number
  readonly symbols: readonly XenonSymbolMeta[]
  readonly hasPrevDay: boolean
  readonly prevDay: XenonPrevDaySummary | null
}

export interface XenonSessionEndInput {
  readonly closes: readonly (number | null)[]
  readonly rangeBps: readonly (number | null)[]
  readonly volumes: readonly (number | null)[]
}

export interface XenonBarInput {
  readonly rollingEntry?: boolean
  readonly observedRanking?: XenonObservedP2Input
  readonly observedOpeningQuotes?: readonly (XenonObservedQuote | null)[]
  readonly observedOpeningCorroboration?: readonly (XenonOpeningCorroboration | null)[]
  readonly useBar0ScoresForW1bDrop?: boolean
  readonly pinnedSides?: ReadonlyMap<string, XenonOrderSide>
  readonly eligibleF1Hedge?: (order: XenonPlannedEnterOrder) => boolean
  readonly eligibleCandidate?: (symbol: string, side?: XenonOrderSide) => boolean
  readonly classifyIneligible?: (
    symbol: string,
    side: XenonOrderSide,
  ) => { readonly category: ObservedP2ExclusionCategory; readonly detail: string } | undefined
  readonly eligibleObservedP2Order?: (
    order: XenonPlannedEnterOrder,
    pinnedOrders?: readonly XenonPlannedEnterOrder[],
  ) => boolean
  readonly selectRollingCoreAlternative?: (input: {
    readonly side: XenonOrderSide
    readonly controlCoreLegs: readonly XenonObservedRankedCandidate[]
    readonly rankedCoreCandidates: readonly XenonObservedRankedCandidate[]
    readonly isCandidateEligible: (leg: XenonObservedRankedCandidate) => boolean
  }) => { readonly replacedSymbol: string; readonly alternativeSymbol: string } | null
  readonly preferIndependent?: XenonExposurePreference
  readonly pinnedSymbols?: ReadonlySet<string>
  readonly totalMinutes: number
  readonly positions: readonly XenonOpenPosition[]
  readonly o0?: readonly (number | null)[]
  readonly c0?: readonly (number | null)[]
  readonly cm?: readonly (number | null)[]
  readonly vm?: readonly (number | null)[]
  readonly c150?: readonly (number | null)[]
  readonly closes0to29?: readonly (readonly (number | null)[])[]
  readonly val0?: readonly boolean[]
  readonly valM?: readonly boolean[]
  readonly val150?: readonly boolean[]
}

export interface XenonHistorySnapshot {
  readonly histCloses: readonly (readonly number[])[]
  readonly histRanges: readonly (readonly number[])[]
  readonly histDvols: readonly (readonly number[])[]
  readonly lastSymbols: readonly string[] | null
}

export interface XenonSessionStateSnapshot {
  readonly bar0Sc: readonly number[] | null
  readonly f1Fired: boolean
  readonly w1aScores: Readonly<Record<string, number>>
  readonly w1bDone: boolean
  readonly p2Done: boolean
}

export interface XenonBarSignalMetrics {
  readonly mac: number | null
  readonly atr10Bps: readonly number[]
  readonly dvol10Usd: readonly number[]
  readonly volScale: number
  readonly mktEr: number | null
  readonly rqBps: number | null
  readonly rqBenchmarkAtr10Bps: number | null
}

const BPS_BIG = 10_000n

const toNum = (v: number | null | undefined): number =>
  v !== null && v !== undefined && Number.isFinite(v) ? v : Number.NaN

const isValidObservedAtr = (atrBps: number | undefined): atrBps is number =>
  atrBps !== undefined && Number.isFinite(atrBps) && atrBps > 0

/**
 * CPython-compatible exact IEEE-754 binary64 round-half-to-even for integer `decimals` in
 * `[-300, 300]`, ensuring bit-exact numeric parity with frozen `strategy.py`.
 */
const roundF64Buf = new Float64Array(1)
const roundU64View = new BigUint64Array(roundF64Buf.buffer)
const MAX_ROUND_DECIMALS = 300

export const roundHalfToEven = (value: number, decimals: number): number => {
  if (!Number.isInteger(decimals) || Math.abs(decimals) > MAX_ROUND_DECIMALS) {
    throw new RangeError(`roundHalfToEven decimals must be an integer in [-300, 300]; received ${String(decimals)}`)
  }
  if (!Number.isFinite(value) || value === 0) return value === 0 ? 0 : value
  const sign = value < 0 ? -1 : 1
  roundF64Buf[0] = Math.abs(value)
  const bits = roundU64View[0] ?? 0n
  const expBits = Number((bits >> 52n) & 0x7ffn)
  const fracBits = bits & ((1n << 52n) - 1n)
  const sig = expBits === 0 ? fracBits : (1n << 52n) | fracBits
  const exp2 = expBits === 0 ? 1 - 1023 - 52 : expBits - 1023 - 52

  let num = sig
  let den = 1n
  if (decimals >= 0) {
    num *= 10n ** BigInt(decimals)
  } else {
    den *= 10n ** BigInt(-decimals)
  }
  if (exp2 >= 0) {
    num <<= BigInt(exp2)
  } else {
    den <<= BigInt(-exp2)
  }

  let quotient = num / den
  if (den > 1n) {
    const rem = num % den
    const twiceRem = rem * 2n
    if (twiceRem > den || (twiceRem === den && (quotient & 1n) === 1n)) {
      quotient += 1n
    }
  }
  if (quotient === 0n) return 0

  const expSuffix = decimals >= 0 ? `e-${decimals}` : `e+${-decimals}`
  const rounded = Number(`${sign < 0 ? '-' : ''}${quotient.toString()}${expSuffix}`)
  return rounded === 0 ? 0 : rounded
}

const medianFinite = (values: readonly number[]): number => {
  const finite: number[] = []
  for (const v of values) {
    if (Number.isFinite(v)) finite.push(v)
  }
  if (finite.length === 0) return Number.NaN
  finite.sort((a, b) => a - b)
  const mid = Math.floor(finite.length / 2)
  const hi = finite[mid]
  if (hi === undefined) return Number.NaN
  if (finite.length % 2 === 1) return hi
  const lo = finite[mid - 1]
  return lo === undefined ? hi : 0.5 * (lo + hi)
}

const meanFinite = (values: readonly number[]): number => {
  let sum = 0
  let count = 0
  for (const v of values) {
    if (Number.isFinite(v)) {
      sum += v
      count += 1
    }
  }
  return count > 0 ? sum / count : Number.NaN
}

const clip = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x))

const selectObservedF3Pair = (input: {
  readonly scores: readonly number[]
  readonly pinnedLongs: readonly number[]
  readonly pinnedShorts: readonly number[]
  readonly longElig: readonly number[]
  readonly shortElig: readonly number[]
  readonly longLiqScores?: readonly number[]
  readonly shortLiqScores?: readonly number[]
}): { readonly longs: number[]; readonly shorts: number[] } => {
  const { scores, pinnedLongs, pinnedShorts, longElig, shortElig, longLiqScores, shortLiqScores } = input
  if (pinnedLongs.length > 1 || pinnedShorts.length > 1) {
    return { longs: [], shorts: [] }
  }
  const sortByScDesc = (a: number, b: number) => {
    const sa = scores[a] ?? 0
    const sb = scores[b] ?? 0
    if (sb !== sa) return sb - sa
    const la = longLiqScores?.[a] ?? 0
    const lb = longLiqScores?.[b] ?? 0
    return lb !== la ? lb - la : a - b
  }
  const sortByScAsc = (a: number, b: number) => {
    const sa = scores[a] ?? 0
    const sb = scores[b] ?? 0
    if (sa !== sb) return sa - sb
    const la = shortLiqScores?.[a] ?? 0
    const lb = shortLiqScores?.[b] ?? 0
    return lb !== la ? lb - la : b - a
  }
  const pinnedLongSet = new Set(pinnedLongs)
  const pinnedShortSet = new Set(pinnedShorts)
  const longIdx = pinnedLongs[0] ?? longElig.filter((si) => !pinnedShortSet.has(si)).sort(sortByScDesc)[0]
  const shortIdx = pinnedShorts[0] ?? shortElig.filter((si) => !pinnedLongSet.has(si)).sort(sortByScAsc)[0]
  if (longIdx === undefined || shortIdx === undefined || longIdx === shortIdx) {
    return { longs: [], shorts: [] }
  }
  const longSc = scores[longIdx]
  const shortSc = scores[shortIdx]
  if (
    longSc === undefined ||
    shortSc === undefined ||
    !Number.isFinite(longSc) ||
    !Number.isFinite(shortSc) ||
    !(longSc > shortSc)
  ) {
    return { longs: [], shorts: [] }
  }
  return { longs: [longIdx], shorts: [shortIdx] }
}

const selectRankedLegs = <T extends { readonly sym: string }>(
  ranked: readonly T[],
  limit: number,
  eligible?: (symbol: string) => boolean,
  pinned?: ReadonlySet<string>,
): T[] => {
  if (limit <= 0) return []
  if (eligible === undefined && (pinned === undefined || pinned.size === 0)) return ranked.slice(0, limit)
  const chosen = new Set<string>()
  if (pinned !== undefined && pinned.size > 0) {
    for (const item of ranked) {
      if (pinned.has(item.sym)) {
        chosen.add(item.sym)
        if (chosen.size >= limit) break
      }
    }
  }
  if (chosen.size < limit) {
    for (const item of ranked) {
      if (chosen.has(item.sym)) continue
      if (eligible === undefined || eligible(item.sym)) {
        chosen.add(item.sym)
        if (chosen.size >= limit) break
      }
    }
  }
  return ranked.filter((item) => chosen.has(item.sym))
}

const computeMedianReturnBps = (
  c150: readonly number[],
  cm: readonly number[],
  val150: readonly boolean[],
  valM: readonly boolean[],
): number => {
  const rets: number[] = []
  for (let i = 0; i < cm.length; i++) {
    const a = c150[i]
    const b = cm[i]
    if (
      val150[i] === true &&
      valM[i] === true &&
      a !== undefined &&
      b !== undefined &&
      Number.isFinite(a) &&
      Number.isFinite(b) &&
      a > 0.0
    ) {
      rets.push((b / a - 1.0) * 1e4)
    }
  }
  const med = medianFinite(rets)
  return Number.isFinite(med) ? med : 0.0
}

/**
 * Cross-sectional rank normalization onto `[-1, 1]` matching `np.linspace(-1.0, 1.0, len(idx))`.
 * Uses deterministic ascending symbol-index tie-breaking (`np.argsort(..., kind='stable')`
 * equivalent) rather than NumPy's platform-dependent default unstable `quicksort` (did not alter
 * the replayed 182-session authentic order streams despite bar-0 ties on 2026-08-26 and 2026-10-20).
 */
const rankNorm = (vals: readonly number[], ok: readonly boolean[], shareTies = false): number[] => {
  const n = vals.length
  const out = Array.from({ length: n }, (): number => Number.NaN)
  const idx: number[] = []
  for (let i = 0; i < n; i++) {
    const v = vals[i]
    if (ok[i] === true && v !== undefined && Number.isFinite(v)) idx.push(i)
  }
  if (idx.length < 2) return out
  idx.sort((a, b) => {
    const va = vals[a] ?? 0
    const vb = vals[b] ?? 0
    return va !== vb ? va - vb : a - b
  })
  const denom = idx.length - 1
  if (!shareTies) {
    const step = 2.0 / denom
    for (let r = 0; r < idx.length; r++) {
      const pos = idx[r]
      if (pos !== undefined) out[pos] = r === denom ? 1.0 : -1.0 + step * r
    }
    return out
  }
  let start = 0
  while (start < idx.length) {
    const startVal = vals[idx[start]!]
    let end = start
    while (end + 1 < idx.length && vals[idx[end + 1]!] === startVal) {
      end += 1
    }
    const sum = start + end
    const score = sum === denom ? 0.0 : (sum - denom) / denom
    for (let r = start; r <= end; r++) {
      out[idx[r]!] = score
    }
    start = end + 1
  }
  return out
}

export const usdToMicros = (priceUsd: number): bigint => BigInt(Math.max(1, Math.round(priceUsd * 1_000_000)))

/**
 * Computes ordered, Alpaca-tick-quantized bigint micros protective brackets for Bayn execution:
 * - Enforces `>= 15bp` stop floor and `+20bp` protective stop-limit collar.
 * - Quantizes entry limit caps INWARD (`DOWN` for LONG, `UP` for SHORT) so post-quantization
 *   entry offsets never exceed `entryLimitSlippageBps`.
 * - Defaults `safetyTakeProfitPriceMicros` to `null` (matching frozen Python `target_price=None`).
 */
export const planXenonProtectiveBracket = (input: {
  readonly symbol: string
  readonly side: XenonOrderSide
  readonly refPriceMicros: bigint
  readonly stopBps: number
  readonly stopLimitSlippageBps: number
  readonly entryLimitSlippageBps: number
  readonly safetyTakeProfitBps?: number | null
}): XenonProtectiveBracketMicros | null => {
  const { symbol, side, refPriceMicros, stopBps, stopLimitSlippageBps, entryLimitSlippageBps } = input
  const safetyTpBps = input.safetyTakeProfitBps ?? null
  if (refPriceMicros <= 0n || stopBps < 15 || stopLimitSlippageBps < 0 || entryLimitSlippageBps < 0) return null
  const sb = BigInt(stopBps)
  const sl = BigInt(stopLimitSlippageBps)
  const el = BigInt(entryLimitSlippageBps)

  if (side === 'LONG') {
    const entryCapRaw = (refPriceMicros * (BPS_BIG + el)) / BPS_BIG
    const entryLimitPriceMicros = quantizeInstrumentPriceMicros(symbol, entryCapRaw, 'DOWN')
    const stopPriceMicros = quantizeInstrumentPriceMicros(symbol, (refPriceMicros * (BPS_BIG - sb)) / BPS_BIG, 'DOWN')
    const stopLimitPriceMicros = quantizeInstrumentPriceMicros(
      symbol,
      (stopPriceMicros * (BPS_BIG - sl)) / BPS_BIG,
      'DOWN',
    )
    const safetyTakeProfitPriceMicros =
      safetyTpBps === null
        ? null
        : quantizeInstrumentPriceMicros(
            symbol,
            (entryLimitPriceMicros * (BPS_BIG + BigInt(safetyTpBps)) + BPS_BIG - 1n) / BPS_BIG,
            'UP',
          )
    if (
      stopLimitPriceMicros <= 0n ||
      stopLimitPriceMicros > stopPriceMicros ||
      stopPriceMicros >= entryLimitPriceMicros
    ) {
      return null
    }
    if (safetyTakeProfitPriceMicros !== null && entryLimitPriceMicros >= safetyTakeProfitPriceMicros) return null
    return {
      entryLimitPriceMicros,
      stopPriceMicros,
      stopLimitPriceMicros,
      safetyTakeProfitPriceMicros,
      stopDistanceBps: stopBps,
    }
  }

  const entryCapRaw = (refPriceMicros * (BPS_BIG - el) + BPS_BIG - 1n) / BPS_BIG
  const entryLimitPriceMicros = quantizeInstrumentPriceMicros(symbol, entryCapRaw, 'UP')
  const stopPriceMicros = quantizeInstrumentPriceMicros(
    symbol,
    (refPriceMicros * (BPS_BIG + sb) + BPS_BIG - 1n) / BPS_BIG,
    'UP',
  )
  const stopLimitPriceMicros = quantizeInstrumentPriceMicros(
    symbol,
    (stopPriceMicros * (BPS_BIG + sl) + BPS_BIG - 1n) / BPS_BIG,
    'UP',
  )
  const safetyTakeProfitPriceMicros =
    safetyTpBps === null
      ? null
      : quantizeInstrumentPriceMicros(
          symbol,
          (entryLimitPriceMicros * (BPS_BIG - BigInt(safetyTpBps))) / BPS_BIG,
          'DOWN',
        )
  if (
    entryLimitPriceMicros <= 0n ||
    entryLimitPriceMicros >= stopPriceMicros ||
    stopPriceMicros > stopLimitPriceMicros
  ) {
    return null
  }
  if (
    safetyTakeProfitPriceMicros !== null &&
    (safetyTakeProfitPriceMicros <= 0n || safetyTakeProfitPriceMicros >= entryLimitPriceMicros)
  ) {
    return null
  }
  return {
    entryLimitPriceMicros,
    stopPriceMicros,
    stopLimitPriceMicros,
    safetyTakeProfitPriceMicros,
    stopDistanceBps: stopBps,
  }
}

const arraysEqual = (a: readonly string[] | null, b: readonly string[]): boolean => {
  if (a === null || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * Pure, deterministic, zero-I/O, zero-hardcoded-ticker TypeScript port of frozen
 * `XenonLiveTOBGrandSlamV2` (run `380d8c16` for `v2d_2phase`; run `2a6ca1bd` for `v2c_prenoon`).
 */
export class XenonIntradayCorePlanner {
  readonly policy: XenonIntradayCorePolicy
  private readonly sizing: XenonEffectiveSizingLimits
  private readonly candidateSymbolSet: ReadonlySet<string>
  private histCloses: number[][] = []
  private histRanges: number[][] = []
  private histDvols: number[][] = []
  private lastSymbols: string[] | null = null
  private symbols: readonly XenonSymbolMeta[] = []
  private inputSymbolCount = 0
  private activeIndices: number[] = []
  private prevDay: XenonPrevDaySummary | null = null
  private equityUsd = 92_905.77
  private equityMicros = 92_905_770_000n
  private readonly useStopLimitBracketRiskCapForP2: boolean
  private flattenMin = 385

  private bar0Sc: number[] | null = null
  private observedBar0Sc: number[] | null = null
  private f1Fired = false
  private w1aScores = new Map<string, number>()
  private w1bDone = false
  private p2Done = false
  private lastMktEr: number | null = null
  private lastRqBps: number | null = null
  private lastRqBenchmarkAtr10Bps: number | null = null
  private lastObservedAtr10Bps: readonly number[] | null = null
  private lastObservedDvol10Usd: readonly number[] | null = null
  private lastObservedP2: XenonObservedP2Selection | undefined
  private lastSelectionExclusions: readonly ObservedP2SelectionExclusion[] = []

  constructor(
    policy: XenonIntradayCorePolicy,
    options?: { readonly riskMultiplier?: XenonRiskMultiplier; readonly useStopLimitBracketRiskCapForP2?: boolean },
  ) {
    this.policy = policy
    this.sizing = resolveXenonEffectiveSizingLimits(policy, options?.riskMultiplier ?? XENON_BASE_RISK_MULTIPLIER)
    this.useStopLimitBracketRiskCapForP2 = options?.useStopLimitBracketRiskCapForP2 === true
    this.candidateSymbolSet = new Set(policy.candidateSymbols)
  }

  exportHistory(): XenonHistorySnapshot {
    return {
      histCloses: this.histCloses.map((row) => [...row]),
      histRanges: this.histRanges.map((row) => [...row]),
      histDvols: this.histDvols.map((row) => [...row]),
      lastSymbols: this.lastSymbols === null ? null : [...this.lastSymbols],
    }
  }

  importHistory(snapshot: XenonHistorySnapshot): void {
    this.histCloses = snapshot.histCloses.map((row) => [...row])
    this.histRanges = snapshot.histRanges.map((row) => [...row])
    this.histDvols = snapshot.histDvols.map((row) => [...row])
    this.lastSymbols = snapshot.lastSymbols === null ? null : [...snapshot.lastSymbols]
  }

  exportSessionState(): XenonSessionStateSnapshot {
    const scores: Record<string, number> = {}
    for (const [k, v] of this.w1aScores.entries()) scores[k] = v
    return {
      bar0Sc: this.bar0Sc === null ? null : [...this.bar0Sc],
      f1Fired: this.f1Fired,
      w1aScores: scores,
      w1bDone: this.w1bDone,
      p2Done: this.p2Done,
    }
  }

  importSessionState(snapshot: XenonSessionStateSnapshot): void {
    this.bar0Sc = snapshot.bar0Sc === null ? null : [...snapshot.bar0Sc]
    this.observedBar0Sc = null
    this.f1Fired = snapshot.f1Fired
    this.w1aScores = new Map<string, number>(Object.entries(snapshot.w1aScores))
    this.w1bDone = snapshot.w1bDone
    this.p2Done = snapshot.p2Done
  }

  exportSignalMetrics(): XenonBarSignalMetrics {
    const nSym = this.symbols.length
    const atr = this.lastObservedAtr10Bps ?? this.atr10Bps(nSym)
    return {
      mac: this.ens235CumMedBps(),
      atr10Bps: atr,
      dvol10Usd: this.lastObservedDvol10Usd ?? this.dvol10(nSym),
      volScale: this.volScale(atr),
      mktEr: this.lastMktEr,
      rqBps: this.lastRqBps,
      rqBenchmarkAtr10Bps: this.lastRqBenchmarkAtr10Bps,
    }
  }

  exportObservedP2(): XenonObservedP2Selection | undefined {
    return this.lastObservedP2
  }

  exportSelectionExclusions(): readonly ObservedP2SelectionExclusion[] {
    return this.lastSelectionExclusions
  }

  private projectNum(arr: readonly (number | null)[] | undefined): number[] {
    if (arr === undefined || arr.length !== this.inputSymbolCount) return []
    return this.activeIndices.map((idx) => toNum(arr[idx]))
  }

  private projectObserved<T>(arr: readonly (T | null)[] | undefined): (T | null)[] {
    if (arr === undefined || arr.length !== this.inputSymbolCount) return []
    return this.activeIndices.map((idx) => arr[idx] ?? null)
  }

  private projectBool(arr: readonly boolean[] | undefined): boolean[] {
    if (arr === undefined || arr.length !== this.inputSymbolCount) return []
    return this.activeIndices.map((idx) => arr[idx] === true)
  }

  private projectMatrix(
    arr: readonly (readonly (number | null)[])[] | undefined,
  ): readonly (readonly (number | null)[])[] {
    if (arr === undefined || arr.length !== this.inputSymbolCount) return []
    return this.activeIndices.map((idx) => arr[idx] ?? [])
  }

  onSessionStart(input: XenonSessionStartInput): void {
    this.inputSymbolCount = input.symbols.length
    const activeIndices: number[] = []
    const filteredSymbols: XenonSymbolMeta[] = []
    for (let i = 0; i < input.symbols.length; i++) {
      const meta = input.symbols[i]
      if (meta !== undefined && meta.candidateSymbol !== false && this.candidateSymbolSet.has(meta.symbol)) {
        activeIndices.push(i)
        filteredSymbols.push(meta)
      }
    }
    this.activeIndices = activeIndices
    const names = filteredSymbols.map((s) => s.symbol)

    if (input.hasPrevDay && input.prevDay !== null) {
      const prevClose = input.prevDay.close
      const prevRange = input.prevDay.rangeBps
      this.prevDay = {
        close:
          prevClose !== null && prevClose.length === this.inputSymbolCount
            ? activeIndices.map((idx) => prevClose[idx] ?? null)
            : null,
        rangeBps:
          prevRange !== null && prevRange.length === this.inputSymbolCount
            ? activeIndices.map((idx) => prevRange[idx] ?? null)
            : null,
      }
    } else {
      this.prevDay = null
    }

    if (!input.hasPrevDay || !arraysEqual(this.lastSymbols, names)) {
      this.histCloses = []
      this.histRanges = []
      this.histDvols = []
    }
    this.lastSymbols = names
    this.symbols = filteredSymbols
    this.equityUsd = input.equityUsd
    this.equityMicros = input.equityMicros ?? BigInt(Math.round(input.equityUsd * 1_000_000))
    this.flattenMin = Math.max(
      1,
      input.totalMinutes - Math.max(input.flattenBeforeCloseMinutes, this.policy.hardFlatBeforeCloseMinutes),
    )
    this.bar0Sc = null
    this.observedBar0Sc = null
    this.f1Fired = false
    this.w1aScores = new Map<string, number>()
    this.w1bDone = false
    this.p2Done = false
    this.lastMktEr = null
    this.lastRqBps = null
    this.lastRqBenchmarkAtr10Bps = null
    this.lastObservedAtr10Bps = null
    this.lastObservedDvol10Usd = null
    this.lastObservedP2 = undefined
  }

  onSessionEnd(summary: XenonSessionEndInput): void {
    const closes = this.projectNum(summary.closes)
    const ranges = this.projectNum(summary.rangeBps)
    const volumes = this.projectNum(summary.volumes)
    this.histCloses.push(closes)
    if (this.histCloses.length > this.policy.lookbackSessions) this.histCloses.shift()
    this.histRanges.push(ranges)
    if (this.histRanges.length > this.policy.lookbackSessions) this.histRanges.shift()
    if (volumes.length === closes.length) {
      const dv = closes.map((c, i) => {
        const v = volumes[i]
        return v !== undefined ? v * c : Number.NaN
      })
      this.histDvols.push(dv)
      if (this.histDvols.length > this.policy.lookbackSessions) this.histDvols.shift()
    }
  }

  private atr10Bps(nSym: number): number[] {
    if (this.histRanges.length > 0) {
      const tail = this.histRanges.slice(-this.policy.atrLookbackSessions)
      const firstLen = tail[0]?.length ?? 0
      if (firstLen === nSym) {
        const out = Array.from({ length: nSym }, (): number => 240.0)
        for (let si = 0; si < nSym; si++) {
          const col: number[] = []
          for (const row of tail) {
            const v = row[si]
            if (v !== undefined && Number.isFinite(v)) col.push(v)
          }
          const med = medianFinite(col)
          out[si] = Number.isFinite(med) && med > 20.0 ? med : 240.0
        }
        return out
      }
    }
    if (this.prevDay !== null && this.prevDay.rangeBps !== null && this.prevDay.rangeBps.length === nSym) {
      return this.prevDay.rangeBps.map((raw) => {
        const r = toNum(raw)
        return Number.isFinite(r) && r > 20.0 ? r : 240.0
      })
    }
    return Array.from({ length: nSym }, (): number => 240.0)
  }

  private observedAtr10Bps(nSym: number, mode: 'opening' | 'p2'): number[] {
    const lookback = this.policy.atrLookbackSessions
    const tail = this.histRanges.slice(-lookback)
    const out = Array.from({ length: nSym }, () => Number.NaN)
    if (tail.length !== lookback || tail.some((row) => row.length !== nSym)) return out
    const previous = this.prevDay?.rangeBps
    if (previous == null || previous.length !== nSym) return out
    const compute = mode === 'p2' ? computeObservedAtr10Bps : computeObservedRawAtr10Bps
    for (let si = 0; si < nSym; si++) {
      if (!(toNum(previous[si]) > 0)) continue
      const med = compute(
        tail.map((row) => toNum(row[si])),
        lookback,
      )
      if (med !== undefined) out[si] = med
    }
    return out
  }

  private maskObservedQuotesByAtr<T>(
    quotes: readonly (T | null)[] | undefined,
    atr: readonly number[],
  ): (T | null)[] | undefined {
    if (quotes === undefined) return undefined
    return quotes.map((quote, si) => (isValidObservedAtr(atr[si]) ? quote : null))
  }

  private dvol10(nSym: number): number[] {
    if (this.histDvols.length > 0) {
      const tail = this.histDvols.slice(-this.policy.dvolLookbackSessions)
      const firstLen = tail[0]?.length ?? 0
      if (firstLen === nSym) {
        const out = Array.from({ length: nSym }, (): number => 0.0)
        for (let si = 0; si < nSym; si++) {
          const col: number[] = []
          for (const row of tail) {
            const v = row[si]
            if (v !== undefined && Number.isFinite(v)) col.push(v)
          }
          const med = medianFinite(col)
          out[si] = Number.isFinite(med) && med > 0.0 ? med : 0.0
        }
        return out
      }
    }
    return Array.from({ length: nSym }, (): number => 0.0)
  }

  private observedDvol10(nSym: number): number[] {
    const lookback = this.policy.dvolLookbackSessions
    const tail = this.histDvols.slice(-lookback)
    const out = Array.from({ length: nSym }, (): number => 0.0)
    if (tail.length !== lookback || tail.some((row) => row.length !== nSym)) return out
    const latest = tail.at(-1)
    for (let si = 0; si < nSym; si++) {
      if (!(toNum(latest?.[si]) > 0)) continue
      const dvols = tail.map((row) => toNum(row[si])).filter((dv) => dv > 0)
      if (dvols.length < Math.ceil(lookback / 2)) continue
      const med = medianFinite(dvols)
      if (Number.isFinite(med) && med > 0.0) out[si] = med
    }
    return out
  }

  private volScale(atr: readonly number[]): number {
    const mktVol = medianFinite(atr)
    if (Number.isFinite(mktVol) && mktVol > 40.0) {
      return clip(this.policy.volTargetBps / mktVol, this.policy.volScaleMin, this.policy.volScaleMax)
    }
    return 1.0
  }

  private ens235CumMedBps(): number | null {
    const vals: number[] = []
    const len = this.histCloses.length
    for (const k of [2, 3, 5] as const) {
      if (len >= k + 1) {
        const cNow = this.histCloses[len - 1]
        const cOld = this.histCloses[len - (k + 1)]
        if (cNow !== undefined && cOld !== undefined && cNow.length === cOld.length) {
          const rets: number[] = []
          for (let i = 0; i < cNow.length; i++) {
            const cn = cNow[i]
            const co = cOld[i]
            if (cn !== undefined && co !== undefined && Number.isFinite(cn) && Number.isFinite(co) && co > 0.0) {
              rets.push((cn / co - 1.0) * 1e4)
            }
          }
          if (rets.length >= 6) {
            const med = medianFinite(rets)
            if (Number.isFinite(med)) vals.push(med)
          }
        }
      }
    }
    return vals.length > 0 ? meanFinite(vals) : null
  }

  private makeEnterOrder(
    sym: string,
    sideNum: 1 | -1,
    notionalUsd: number,
    refPx: number,
    holdMinutes: number,
    tag: XenonOrderTag,
    stopBps: number,
  ): XenonPlannedEnterOrder | null {
    if (!Number.isFinite(refPx) || refPx <= 0.0) return null
    const stopPct = stopBps / 10_000
    const stopPrice = roundHalfToEven(refPx * (1.0 - sideNum * stopPct), 4)
    const riskCap = ((this.sizing.riskBudgetBps / 10_000) * this.equityUsd) / stopPct
    let capped = Math.min(notionalUsd, riskCap)
    if (capped < this.policy.minOrderNotionalUsd) return null
    const side: XenonOrderSide = sideNum > 0 ? 'LONG' : 'SHORT'
    const bracketMicros = planXenonProtectiveBracket({
      symbol: sym,
      side,
      refPriceMicros: usdToMicros(refPx),
      stopBps,
      stopLimitSlippageBps: this.policy.protectiveStopLimitSlippageBps,
      entryLimitSlippageBps: this.policy.maximumEntryLimitSlippageBps,
    })
    if (bracketMicros === null) return null
    let bracketRiskCapMicros: bigint | undefined
    if (this.useStopLimitBracketRiskCapForP2 && tag.startsWith('P2_MID')) {
      const perShareStopLimitRiskMicros =
        side === 'SHORT'
          ? bracketMicros.stopLimitPriceMicros - bracketMicros.entryLimitPriceMicros
          : bracketMicros.entryLimitPriceMicros - bracketMicros.stopLimitPriceMicros
      if (perShareStopLimitRiskMicros <= 0n) return null
      const riskBudgetMicros = (this.equityMicros * BigInt(this.sizing.riskBudgetBps)) / BPS_BIG
      const maxBracketShares = riskBudgetMicros / perShareStopLimitRiskMicros
      bracketRiskCapMicros = ((maxBracketShares * bracketMicros.entryLimitPriceMicros) / CENT_MICROS) * CENT_MICROS
      capped = Math.min(capped, notionalMicrosToUsd(bracketRiskCapMicros))
      if (capped < this.policy.minOrderNotionalUsd) return null
    }
    const rawRoundedNotionalUsd = roundHalfToEven(capped, 2)
    const rawNotionalMicros = BigInt(Math.round(rawRoundedNotionalUsd * 100)) * CENT_MICROS
    const notionalMicros =
      bracketRiskCapMicros !== undefined && rawNotionalMicros > bracketRiskCapMicros
        ? bracketRiskCapMicros
        : rawNotionalMicros
    const roundedNotionalUsd =
      notionalMicros === rawNotionalMicros ? rawRoundedNotionalUsd : notionalMicrosToUsd(notionalMicros)
    return {
      action: 'ENTER',
      symbol: sym,
      side,
      notionalUsd: roundedNotionalUsd,
      notionalMicros,
      stopPrice,
      maxHoldMinutes: holdMinutes,
      tag,
      bracketMicros,
    }
  }

  private rankEtfs(
    cm: readonly number[],
    vm: readonly number[],
    valM: readonly boolean[],
    dvol: readonly number[],
    obsQuotes?: readonly (XenonObservedQuote | null)[],
    side: 1 | -1 = 1,
    pinnedSymbols?: ReadonlySet<string>,
    obsCorroboration?: readonly (XenonOpeningCorroboration | null)[],
  ): { readonly si: number; readonly sym: string; readonly histDv: number; readonly px: number }[] {
    const cands: {
      readonly si: number
      readonly sym: string
      readonly histDv: number
      readonly px: number
      readonly score: number
    }[] = []
    for (let si = 0; si < this.symbols.length; si++) {
      const meta = this.symbols[si]
      if (meta === undefined || meta.cluster !== 'BROAD_INDEX' || meta.candidateSymbol === false) continue
      if (valM[si] !== true) continue
      const px = cm[si]
      if (px === undefined || !Number.isFinite(px) || px <= 0.0) continue
      let score = 0
      if (obsQuotes !== undefined) {
        const isPinned = pinnedSymbols?.has(meta.symbol) === true
        const liq = observedSideLiquidity(obsQuotes[si], side)
        const nativeOk =
          liq !== null &&
          liq.halfSpreadBps * 2 <= OBSERVED_P2_RANKING_CONFIG.maxObservedSpreadBps &&
          liq.sideTobUsd >= this.policy.minTobUsd
        const corrob = obsCorroboration?.[si]
        const corrobOk = liq !== null && corrob?.corroborated === true
        if (!isPinned && !nativeOk && !corrobOk) {
          continue
        }
        if (nativeOk && liq !== null) {
          score = liq.sideTobUsd / Math.max(liq.halfSpreadBps, 0.2)
        } else if (corrobOk && corrob !== undefined && corrob !== null) {
          const effTob = side > 0 ? corrob.effectiveLongTobUsd : corrob.effectiveShortTobUsd
          score = effTob / Math.max(corrob.effectiveHalfSpreadBps, 0.2)
        } else {
          score = 0
        }
      }
      const vol = vm[si]
      const barDv = vol !== undefined && Number.isFinite(vol) ? px * Math.max(vol, 0.0) : 0.0
      const dv = dvol[si] ?? 0.0
      const histDv = dv > 0.0 ? dv : barDv
      cands.push({ si, sym: meta.symbol, histDv, px, score })
    }
    cands.sort((a, b) => {
      if (obsQuotes !== undefined && b.score !== a.score) return b.score - a.score
      if (b.histDv !== a.histDv) return b.histDv - a.histDv
      return b.sym > a.sym ? 1 : b.sym < a.sym ? -1 : 0
    })
    return cands
  }

  private rankSemis(
    cm: readonly number[],
    valM: readonly boolean[],
    atr: readonly number[],
    obsQuotes?: readonly (XenonObservedQuote | null)[],
    side: 1 | -1 = 1,
    pinnedSymbols?: ReadonlySet<string>,
    obsCorroboration?: readonly (XenonOpeningCorroboration | null)[],
  ): { readonly si: number; readonly sym: string; readonly score: number; readonly px: number }[] {
    const cands: { readonly si: number; readonly sym: string; readonly score: number; readonly px: number }[] = []
    for (let si = 0; si < this.symbols.length; si++) {
      const meta = this.symbols[si]
      if (meta === undefined || meta.cluster !== 'SEMICONDUCTORS' || meta.candidateSymbol === false) continue
      if (valM[si] !== true) continue
      const px = cm[si]
      if (px === undefined || !Number.isFinite(px) || px <= 0.0) continue
      const atrSi = atr[si]
      if (obsQuotes !== undefined) {
        const isPinned = pinnedSymbols?.has(meta.symbol) === true
        const liq = observedSideLiquidity(obsQuotes[si], side)
        const validAtr = isValidObservedAtr(atrSi)
        const nativeOk =
          liq !== null &&
          validAtr &&
          liq.halfSpreadBps <= this.policy.maxSemiHalfSpreadBps &&
          liq.sideTobUsd >= this.policy.minTobUsd
        const corrob = obsCorroboration?.[si]
        const corrobOk = liq !== null && validAtr && corrob?.corroborated === true
        if (!isPinned && !nativeOk && !corrobOk) {
          continue
        }
        const score =
          nativeOk && liq !== null && validAtr
            ? liq.sideTobUsd / (Math.max(liq.halfSpreadBps, 0.2) * Math.max(atrSi, 50.0))
            : corrobOk && validAtr && corrob !== undefined && corrob !== null
              ? (side > 0 ? corrob.effectiveLongTobUsd : corrob.effectiveShortTobUsd) /
                (Math.max(corrob.effectiveHalfSpreadBps, 0.2) * Math.max(atrSi, 50.0))
              : Number.POSITIVE_INFINITY
        cands.push({ si, sym: meta.symbol, score, px })
        continue
      }
      const legacyAtrSi = atrSi ?? 240.0
      if (meta.baseHalfSpreadBps <= this.policy.maxSemiHalfSpreadBps && meta.tobUsd >= this.policy.minTobUsd) {
        const score = meta.tobUsd / (Math.max(meta.baseHalfSpreadBps, 0.2) * Math.max(legacyAtrSi, 50.0))
        cands.push({ si, sym: meta.symbol, score, px })
      }
    }
    cands.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.si - b.si))
    return cands
  }

  onBar(m: number, input: XenonBarInput): XenonPlannedOrder[] {
    const nSym = this.symbols.length
    const orders: XenonPlannedOrder[] = []
    const positions = input.positions.filter((pos) => this.candidateSymbolSet.has(pos.symbol))

    if (
      this.policy.enableP2Mid &&
      m === Math.min(this.policy.p2MidExitMinute, this.flattenMin - 5) &&
      positions.length > 0 &&
      this.p2Done
    ) {
      return positions.map((pos) => ({ action: 'EXIT' as const, symbol: pos.symbol, tag: 'P2_EXIT' }))
    }

    if (m === 0) {
      const o0 = this.projectNum(input.o0)
      const c0 = this.projectNum(input.c0)
      const val0 = this.projectBool(input.val0)
      if (o0.length !== nSym || c0.length !== nSym || val0.length !== nSym) return orders
      const observedOpening = input.observedOpeningQuotes !== undefined
      const prevRanges = this.prevDay?.rangeBps
      const prevCloses = this.prevDay?.close
      const hasPrevRanges = prevRanges !== undefined && prevRanges !== null && prevRanges.length === nSym
      const hasPrevCloses = prevCloses !== undefined && prevCloses !== null && prevCloses.length === nSym
      const ok0 = Array.from({ length: nSym }, (): boolean => false)
      for (let i = 0; i < nSym; i++) {
        const oi = o0[i]
        const ci = c0[i]
        const prevOk =
          !observedOpening ||
          (hasPrevRanges && hasPrevCloses && toNum(prevRanges[i]) > 0.0 && toNum(prevCloses[i]) > 0.0)
        ok0[i] =
          prevOk &&
          val0[i] === true &&
          oi !== undefined &&
          ci !== undefined &&
          Number.isFinite(oi) &&
          Number.isFinite(ci) &&
          oi > 0.0
      }

      const pr = Array.from({ length: nSym }, (): number => 200.0)
      if (this.prevDay !== null && this.prevDay.rangeBps !== null && this.prevDay.rangeBps.length === nSym) {
        for (let i = 0; i < nSym; i++) {
          const r = toNum(this.prevDay.rangeBps[i])
          pr[i] = Number.isFinite(r) && r > 0.0 ? clip(r, 60.0, 600.0) : 200.0
        }
      } else if (this.histRanges.length > 0) {
        const tail = this.histRanges.slice(-this.policy.atrLookbackSessions)
        if ((tail[0]?.length ?? 0) === nSym) {
          for (let i = 0; i < nSym; i++) {
            const col: number[] = []
            for (const row of tail) {
              const v = row[i]
              if (v !== undefined && Number.isFinite(v)) col.push(v)
            }
            const mn = meanFinite(col)
            pr[i] = Number.isFinite(mn) && mn > 0.0 ? clip(mn, 60.0, 600.0) : 200.0
          }
        }
      }

      const b0 = Array.from({ length: nSym }, (): number => Number.NaN)
      for (let i = 0; i < nSym; i++) {
        if (ok0[i] === true) {
          const oi = o0[i] ?? 0
          const ci = c0[i] ?? 0
          b0[i] = (ci / Math.max(oi, 1e-6) - 1.0) * 1e4
        }
      }

      const c0Pc = [...b0]
      if (this.prevDay !== null && this.prevDay.close !== null && this.prevDay.close.length === nSym) {
        for (let i = 0; i < nSym; i++) {
          const pc = toNum(this.prevDay.close[i])
          const ci = c0[i] ?? 0
          if (ok0[i] === true && Number.isFinite(pc) && pc > 0.0) {
            c0Pc[i] = (ci / Math.max(pc, 1e-6) - 1.0) * 1e4
          }
        }
      }

      const ratio1 = c0Pc.map((v, i) => v / (pr[i] ?? 200.0))
      const ratio2 = b0.map((v, i) => v / (pr[i] ?? 200.0))
      const obsRn1 = rankNorm(ratio1, ok0, true)
      const obsRn2 = rankNorm(ratio2, ok0, true)
      this.observedBar0Sc = obsRn1.map((v, i) => 0.5 * v + 0.5 * (obsRn2[i] ?? Number.NaN))
      if (input.observedOpeningQuotes !== undefined) {
        this.bar0Sc = this.observedBar0Sc
      } else {
        const rn1 = rankNorm(ratio1, ok0, false)
        const rn2 = rankNorm(ratio2, ok0, false)
        this.bar0Sc = rn1.map((v, i) => 0.5 * v + 0.5 * (rn2[i] ?? Number.NaN))
      }
      return orders
    }

    if (m === 1 && positions.length === 0 && m < Math.min(150, this.flattenMin - 10)) {
      const o0 = this.projectNum(input.o0)
      const cm = this.projectNum(input.cm)
      const vm = this.projectNum(input.vm)
      const val0 = this.projectBool(input.val0)
      const valM = this.projectBool(input.valM)
      if (o0.length !== nSym || cm.length !== nSym || val0.length !== nSym || valM.length !== nSym) return orders
      const rawObsQuotes =
        input.observedOpeningQuotes === undefined ? undefined : this.projectObserved(input.observedOpeningQuotes)
      if (rawObsQuotes !== undefined && rawObsQuotes.length !== nSym) return orders
      const rawObsCorroboration =
        input.observedOpeningCorroboration === undefined
          ? undefined
          : this.projectObserved(input.observedOpeningCorroboration)
      if (rawObsCorroboration !== undefined && rawObsCorroboration.length !== nSym) return orders

      const okOpen = Array.from({ length: nSym }, (): boolean => false)
      let okCount = 0
      const obBps = Array.from({ length: nSym }, (): number => Number.NaN)
      for (let i = 0; i < nSym; i++) {
        const oi = o0[i]
        const ci = cm[i]
        const valid =
          val0[i] === true &&
          valM[i] === true &&
          oi !== undefined &&
          ci !== undefined &&
          Number.isFinite(oi) &&
          Number.isFinite(ci) &&
          oi > 0.0 &&
          ci > 0.0
        okOpen[i] = valid
        if (valid) {
          okCount += 1
          obBps[i] = (ci / oi - 1.0) * 1e4
        }
      }
      if (okCount < 6) return orders

      const mktOb = meanFinite(obBps)
      const mac = this.ens235CumMedBps()
      this.lastObservedAtr10Bps = rawObsQuotes === undefined ? null : this.observedAtr10Bps(nSym, 'opening')
      this.lastObservedDvol10Usd = rawObsQuotes === undefined ? null : this.observedDvol10(nSym)
      const atr = this.lastObservedAtr10Bps ?? this.atr10Bps(nSym)
      const dv = this.lastObservedDvol10Usd ?? this.dvol10(nSym)
      const vsc = this.volScale(atr)
      const obsQuotes = this.maskObservedQuotesByAtr(rawObsQuotes, atr)
      const obsCorroboration = this.maskObservedQuotesByAtr(rawObsCorroboration, atr)

      if (
        mac !== null &&
        Math.abs(mac) >= this.policy.macroMinBps &&
        mac * mktOb > 0.0 &&
        Math.abs(mktOb) >= this.policy.openMinBps
      ) {
        this.f1Fired = true
        const dm: 1 | -1 = mac > 0.0 ? 1 : -1
        const hedgeSide: 1 | -1 = dm === 1 ? -1 : 1
        const hedgeOrderSide: XenonOrderSide = hedgeSide > 0 ? 'LONG' : 'SHORT'
        const dirOrderSide: XenonOrderSide = dm > 0 ? 'LONG' : 'SHORT'
        const isPinnedForSide = (sym: string, side: XenonOrderSide): boolean =>
          input.pinnedSymbols?.has(sym) === true &&
          (input.pinnedSides === undefined || input.pinnedSides.get(sym) === side)
        const isPinnedOppositeSide = (sym: string, side: XenonOrderSide): boolean => {
          const pinnedSide = input.pinnedSymbols?.has(sym) === true ? input.pinnedSides?.get(sym) : undefined
          return pinnedSide !== undefined && pinnedSide !== side
        }
        const dirPinnedSymbols =
          obsQuotes !== undefined && input.pinnedSymbols !== undefined && input.pinnedSides !== undefined
            ? new Set([...input.pinnedSymbols].filter((sym) => input.pinnedSides!.get(sym) === dirOrderSide))
            : input.pinnedSymbols
        let counter = 0.0
        const megas: {
          readonly si: number
          readonly sym: string
          readonly score: number
          readonly px: number
          readonly pinned: boolean
        }[] = []
        for (let si = 0; si < nSym; si++) {
          const meta = this.symbols[si]
          if (meta === undefined || meta.cluster !== 'MEGACAP_TECH' || meta.candidateSymbol === false) continue
          if (okOpen[si] !== true) continue
          if (obsQuotes !== undefined) {
            if (isPinnedOppositeSide(meta.symbol, hedgeOrderSide)) continue
            const isPinned = isPinnedForSide(meta.symbol, hedgeOrderSide)
            if (!isPinned) {
              const liq = observedSideLiquidity(obsQuotes[si], hedgeSide)
              const nativeOk =
                liq !== null &&
                liq.halfSpreadBps <= this.policy.maxMegaHalfSpreadBps &&
                liq.sideTobUsd >= this.policy.minTobUsd
              const corrobOk = liq !== null && obsCorroboration?.[si]?.corroborated === true
              if (!nativeOk && !corrobOk) {
                continue
              }
              if (input.eligibleCandidate !== undefined && !input.eligibleCandidate(meta.symbol, hedgeOrderSide)) {
                continue
              }
            }
            const ob = obBps[si] ?? 0.0
            const px = cm[si] ?? 0.0
            megas.push({ si, sym: meta.symbol, score: -dm * ob, px, pinned: isPinned })
            continue
          }
          if (meta.baseHalfSpreadBps <= this.policy.maxMegaHalfSpreadBps && meta.tobUsd >= this.policy.minTobUsd) {
            const ob = obBps[si] ?? 0.0
            const px = cm[si] ?? 0.0
            megas.push({ si, sym: meta.symbol, score: -dm * ob, px, pinned: false })
          }
        }
        megas.sort((a, b) => {
          if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
          if (b.score !== a.score) return b.score - a.score
          return a.si - b.si
        })
        for (const mega of megas) {
          const hedge = this.makeEnterOrder(
            mega.sym,
            hedgeSide,
            this.sizing.f1EquityCapUsd * vsc,
            mega.px,
            this.policy.preNoonHoldMinutes,
            'F1_MEGA_HEDGE',
            this.policy.f1StopBps,
          )
          if (input.eligibleF1Hedge !== undefined && (hedge === null || !input.eligibleF1Hedge(hedge))) continue
          if (hedge === null) {
            if (obsQuotes !== undefined) continue
            break
          }
          orders.push(hedge)
          counter = hedge.notionalUsd
          break
        }
        const hedgeOrder = orders[0]
        const hasHedge = hedgeOrder !== undefined
        const hedgePinned = hasHedge && isPinnedForSide(hedgeOrder.symbol, hedgeOrderSide)
        const hasDirPin =
          obsQuotes !== undefined &&
          dirPinnedSymbols !== undefined &&
          this.symbols.some(
            (meta) =>
              meta.candidateSymbol !== false &&
              (meta.cluster === 'SEMICONDUCTORS' || meta.cluster === 'BROAD_INDEX') &&
              dirPinnedSymbols.has(meta.symbol),
          )
        if (!hasHedge && (obsQuotes === undefined ? input.eligibleF1Hedge !== undefined : !hasDirPin)) {
          return orders
        }

        const sideEligible =
          obsQuotes === undefined || input.eligibleCandidate === undefined
            ? input.eligibleCandidate
            : (sym: string) => input.eligibleCandidate!(sym, dirOrderSide)
        const dirSideEligible = obsQuotes !== undefined && !hasHedge ? () => false : sideEligible
        const rankedSemisRaw = this.rankSemis(cm, valM, atr, obsQuotes, dm, dirPinnedSymbols, obsCorroboration)
        const rankedSemis =
          obsQuotes !== undefined
            ? rankedSemisRaw.filter((cand) => !isPinnedOppositeSide(cand.sym, dirOrderSide))
            : rankedSemisRaw
        const semis = selectRankedLegs(rankedSemis, 2, dirSideEligible, dirPinnedSymbols)
        const unfilteredSemiSlots = obsQuotes !== undefined && !hasHedge ? semis : rankedSemis.slice(0, 2)
        const rankedEtfsRaw = this.rankEtfs(cm, vm, valM, dv, obsQuotes, dm, dirPinnedSymbols, obsCorroboration)
        const rankedEtfs =
          obsQuotes !== undefined
            ? rankedEtfsRaw.filter((cand) => !isPinnedOppositeSide(cand.sym, dirOrderSide))
            : rankedEtfsRaw
        const etfs = selectRankedLegs(rankedEtfs, 1, dirSideEligible, dirPinnedSymbols)
        const budget = this.sizing.f1NetBudgetEquityFraction * this.equityUsd + counter
        let used = 0.0
        for (let slot = 0; slot < Math.max(semis.length, unfilteredSemiSlots.length); slot++) {
          const capS = this.sizing.f1EquityCapUsd * vsc
          const nU = Math.min(
            capS,
            budget - used,
            this.sizing.f1GrossBudgetEquityFraction * this.equityUsd - counter - used,
          )
          const selected = semis[slot]
          const leg = selected ?? unfilteredSemiSlots[slot]
          if (leg === undefined) continue
          const o = this.makeEnterOrder(
            leg.sym,
            dm,
            nU,
            leg.px,
            this.policy.preNoonHoldMinutes,
            'F1_DIR_SEMI',
            this.policy.f1StopBps,
          )
          if (o !== null) {
            // Reserve omitted unfiltered semi slot notional so surviving ETF/batch-colliding plans match legacy sizing.
            if (selected !== undefined) orders.push(o)
            used += o.notionalUsd
          }
        }
        const topEtf = etfs[0]
        if (topEtf !== undefined) {
          const capS = this.sizing.etfCapUsd * vsc
          const nU = Math.min(
            capS,
            budget - used,
            this.sizing.f1GrossBudgetEquityFraction * this.equityUsd - counter - used,
          )
          const o = this.makeEnterOrder(
            topEtf.sym,
            dm,
            nU,
            topEtf.px,
            this.policy.preNoonHoldMinutes,
            'F1_DIR_ETF',
            this.policy.etfStopBps,
          )
          if (o !== null) {
            orders.push(o)
            used += o.notionalUsd
          }
        }
        if (
          obsQuotes !== undefined &&
          !hedgePinned &&
          !orders.some((order) => order.action === 'ENTER' && order.tag !== 'F1_MEGA_HEDGE')
        ) {
          return []
        }
        return orders
      }

      if (this.bar0Sc !== null) {
        const sc = obsQuotes !== undefined ? (this.observedBar0Sc ?? this.bar0Sc) : this.bar0Sc
        const nonEtfAtrs: number[] = []
        for (let si = 0; si < nSym; si++) {
          const meta = this.symbols[si]
          const atrSi = atr[si]
          if (
            meta !== undefined &&
            meta.cluster !== 'BROAD_INDEX' &&
            meta.candidateSymbol !== false &&
            (obsQuotes !== undefined ? isValidObservedAtr(atrSi) : atrSi !== undefined)
          ) {
            nonEtfAtrs.push(atrSi!)
          }
        }
        const atrCap =
          nonEtfAtrs.length > 0
            ? this.policy.f3AtrMultiplier * medianFinite(nonEtfAtrs)
            : obsQuotes !== undefined
              ? Number.NaN
              : 500.0
        const sortByScDesc = (a: number, b: number) => {
          const sa = sc[a] ?? 0
          const sb = sc[b] ?? 0
          return sb !== sa ? sb - sa : a - b
        }
        let longs: number[] = []
        let shorts: number[] = []
        if (obsQuotes !== undefined) {
          const pinnedLongs: number[] = []
          const pinnedShorts: number[] = []
          const longElig: number[] = []
          const shortElig: number[] = []
          const longLiqScores = Array.from({ length: nSym }, (): number => 0)
          const shortLiqScores = Array.from({ length: nSym }, (): number => 0)
          for (let si = 0; si < nSym; si++) {
            const meta = this.symbols[si]
            const scSi = sc[si]
            const atrSi = atr[si]
            if (
              meta === undefined ||
              meta.cluster === 'BROAD_INDEX' ||
              meta.candidateSymbol === false ||
              okOpen[si] !== true ||
              scSi === undefined ||
              !Number.isFinite(scSi) ||
              atrSi === undefined
            ) {
              continue
            }
            const pinnedSide =
              input.pinnedSymbols?.has(meta.symbol) === true ? input.pinnedSides?.get(meta.symbol) : undefined
            if (pinnedSide === 'LONG') {
              pinnedLongs.push(si)
              continue
            }
            if (pinnedSide === 'SHORT') {
              pinnedShorts.push(si)
              continue
            }
            if (!(atrSi <= atrCap)) continue
            const px = cm[si]
            if (px === undefined || !Number.isFinite(px) || px <= 0) continue
            const corrob = obsCorroboration?.[si]
            const longLiq = observedSideLiquidity(obsQuotes[si], 1)
            const longNativeOk =
              longLiq !== null &&
              longLiq.halfSpreadBps <= this.policy.maxF3HalfSpreadBps &&
              longLiq.sideTobUsd >= this.policy.minTobUsd
            const longCorrobOk = longLiq !== null && corrob?.corroborated === true
            if (
              (longNativeOk || longCorrobOk) &&
              (input.eligibleCandidate === undefined || input.eligibleCandidate(meta.symbol, 'LONG')) &&
              this.makeEnterOrder(
                meta.symbol,
                1,
                this.sizing.f3EquityCapUsd,
                px,
                this.policy.preNoonHoldMinutes,
                'F3_W1A_L',
                this.policy.f3StopBps,
              ) !== null
            ) {
              longElig.push(si)
              longLiqScores[si] =
                longNativeOk && longLiq !== null
                  ? longLiq.sideTobUsd / Math.max(longLiq.halfSpreadBps, 0.2)
                  : corrob !== undefined && corrob !== null
                    ? corrob.effectiveLongTobUsd / Math.max(corrob.effectiveHalfSpreadBps, 0.2)
                    : 0
            }
            const shortLiq = observedSideLiquidity(obsQuotes[si], -1)
            const shortNativeOk =
              shortLiq !== null &&
              shortLiq.halfSpreadBps <= this.policy.maxF3HalfSpreadBps &&
              shortLiq.sideTobUsd >= this.policy.minTobUsd
            const shortCorrobOk = shortLiq !== null && corrob?.corroborated === true
            if (
              (shortNativeOk || shortCorrobOk) &&
              (input.eligibleCandidate === undefined || input.eligibleCandidate(meta.symbol, 'SHORT')) &&
              this.makeEnterOrder(
                meta.symbol,
                -1,
                this.sizing.f3EquityCapUsd,
                px,
                this.policy.preNoonHoldMinutes,
                'F3_W1A_S',
                this.policy.f3StopBps,
              ) !== null
            ) {
              shortElig.push(si)
              shortLiqScores[si] =
                shortNativeOk && shortLiq !== null
                  ? shortLiq.sideTobUsd / Math.max(shortLiq.halfSpreadBps, 0.2)
                  : corrob !== undefined && corrob !== null
                    ? corrob.effectiveShortTobUsd / Math.max(corrob.effectiveHalfSpreadBps, 0.2)
                    : 0
            }
          }
          ;({ longs, shorts } = selectObservedF3Pair({
            scores: sc,
            pinnedLongs,
            pinnedShorts,
            longElig,
            shortElig,
            longLiqScores,
            shortLiqScores,
          }))
        } else {
          const elig: number[] = []
          for (let si = 0; si < nSym; si++) {
            const meta = this.symbols[si]
            const scSi = sc[si]
            const atrSi = atr[si]
            if (
              meta !== undefined &&
              meta.cluster !== 'BROAD_INDEX' &&
              meta.candidateSymbol !== false &&
              okOpen[si] === true &&
              scSi !== undefined &&
              Number.isFinite(scSi) &&
              atrSi !== undefined &&
              meta.baseHalfSpreadBps <= this.policy.maxF3HalfSpreadBps &&
              meta.tobUsd >= this.policy.minTobUsd &&
              atrSi <= atrCap
            ) {
              elig.push(si)
            }
          }
          if (elig.length >= 4) {
            elig.sort(sortByScDesc)
            const clL = new Map<string, number>()
            const clS = new Map<string, number>()
            for (const si of elig) {
              const cl = this.symbols[si]?.cluster ?? 'OTHER'
              const cnt = clL.get(cl) ?? 0
              if (cnt < 2) {
                longs.push(si)
                clL.set(cl, cnt + 1)
              }
              if (longs.length === 2) break
            }
            const lset = new Set(longs)
            for (let idx = elig.length - 1; idx >= 0; idx--) {
              const si = elig[idx]
              if (si === undefined || lset.has(si)) continue
              const cl = this.symbols[si]?.cluster ?? 'OTHER'
              const cnt = clS.get(cl) ?? 0
              if (cnt < 2) {
                shorts.push(si)
                clS.set(cl, cnt + 1)
              }
              if (shorts.length === 2) break
            }
          }
          if (longs.length !== 2 || shorts.length !== 2) {
            longs = []
            shorts = []
          }
        }
        if (longs.length > 0 && longs.length === shorts.length) {
          if (obsQuotes !== undefined) {
            const builtLongs: XenonPlannedEnterOrder[] = []
            const builtShorts: XenonPlannedEnterOrder[] = []
            const groups: readonly (readonly [1 | -1, readonly number[], XenonOrderTag, XenonPlannedEnterOrder[]])[] = [
              [1, longs, 'F3_W1A_L', builtLongs],
              [-1, shorts, 'F3_W1A_S', builtShorts],
            ]
            for (const [sd, arr, tag, bucket] of groups) {
              for (const si of arr) {
                const sym = this.symbols[si]?.symbol
                const px = cm[si]
                if (sym === undefined || px === undefined) continue
                const o = this.makeEnterOrder(
                  sym,
                  sd,
                  this.sizing.f3EquityCapUsd,
                  px,
                  this.policy.preNoonHoldMinutes,
                  tag,
                  this.policy.f3StopBps,
                )
                if (o !== null) bucket.push(o)
              }
            }
            if (builtLongs.length === longs.length && builtShorts.length === shorts.length) {
              for (const si of [...longs, ...shorts]) {
                const sym = this.symbols[si]?.symbol
                const scSi = sc[si]
                if (sym !== undefined && scSi !== undefined) this.w1aScores.set(sym, scSi)
              }
              orders.push(...builtLongs, ...builtShorts)
            }
          } else {
            const groups: readonly (readonly [1 | -1, readonly number[], XenonOrderTag])[] = [
              [1, longs, 'F3_W1A_L'],
              [-1, shorts, 'F3_W1A_S'],
            ]
            for (const [sd, arr, tag] of groups) {
              for (const si of arr) {
                const sym = this.symbols[si]?.symbol
                const px = cm[si]
                const scSi = sc[si]
                if (sym === undefined || px === undefined || scSi === undefined) continue
                this.w1aScores.set(sym, scSi)
                const o = this.makeEnterOrder(
                  sym,
                  sd,
                  this.sizing.f3EquityCapUsd,
                  px,
                  this.policy.preNoonHoldMinutes,
                  tag,
                  this.policy.f3StopBps,
                )
                if (o !== null) orders.push(o)
              }
            }
          }
        }
      }
      return orders
    }

    if (m === 29 && !this.f1Fired && !this.w1bDone && this.flattenMin - m >= 45) {
      const o0 = this.projectNum(input.o0)
      const cs = this.projectMatrix(input.closes0to29)
      const vm = this.projectNum(input.vm)
      const val0 = this.projectBool(input.val0)
      const valM = this.projectBool(input.valM)
      if (o0.length !== nSym || cs.length !== nSym || val0.length !== nSym || valM.length !== nSym) return orders
      const rawObsQuotes =
        input.observedOpeningQuotes === undefined ? undefined : this.projectObserved(input.observedOpeningQuotes)
      if (rawObsQuotes !== undefined && rawObsQuotes.length !== nSym) return orders
      const rawObsCorroboration =
        input.observedOpeningCorroboration === undefined
          ? undefined
          : this.projectObserved(input.observedOpeningCorroboration)
      if (rawObsCorroboration !== undefined && rawObsCorroboration.length !== nSym) return orders
      this.w1bDone = true
      this.lastObservedAtr10Bps = rawObsQuotes === undefined ? null : this.observedAtr10Bps(nSym, 'opening')
      this.lastObservedDvol10Usd = rawObsQuotes === undefined ? null : this.observedDvol10(nSym)
      const obsQuotes =
        this.lastObservedAtr10Bps === null
          ? undefined
          : this.maskObservedQuotesByAtr(rawObsQuotes, this.lastObservedAtr10Bps)

      const ers: number[] = []
      const cm29 = Array.from({ length: nSym }, (): number => Number.NaN)
      for (let i = 0; i < nSym; i++) {
        const rowRaw = cs[i]
        const oi = o0[i]
        if (rowRaw === undefined || rowRaw.length < 30) continue
        const row = rowRaw.slice(0, 30).map(toNum)
        const lastC = row[29]
        if (lastC !== undefined) cm29[i] = lastC
        if (
          val0[i] === true &&
          valM[i] === true &&
          oi !== undefined &&
          Number.isFinite(oi) &&
          oi > 0.0 &&
          row.every((v) => Number.isFinite(v) && (obsQuotes === undefined || v > 0.0))
        ) {
          const cFirst = row[0] ?? 0
          const cLast = row[29] ?? 0
          let path = Math.abs(cFirst - oi) + 1e-6
          for (let t = 1; t < 30; t++) {
            path += Math.abs((row[t] ?? 0) - (row[t - 1] ?? 0))
          }
          ers.push((cLast - oi) / path)
        }
      }
      const minErSymbols = obsQuotes === undefined ? 1 : OBSERVED_P2_RANKING_CONFIG.minValidUniverseSymbols
      if (ers.length >= minErSymbols) {
        const mktEr = meanFinite(ers)
        this.lastMktEr = Number.isFinite(mktEr) ? mktEr : null
        if (Number.isFinite(mktEr) && Math.abs(mktEr) > 1e-6) {
          const dAm: 1 | -1 = mktEr > 0.0 ? -1 : 1
          const activeBySym = new Map<string, XenonOpenPosition>()
          for (const pos of positions) activeBySym.set(pos.symbol, pos)
          const domOpen = positions.filter((p) => (p.side === 'LONG' ? 1 : -1) === dAm).map((p) => p.symbol)
          let oppOpen = positions.filter((p) => (p.side === 'LONG' ? 1 : -1) === -dAm).map((p) => p.symbol)
          if (oppOpen.length >= 2) {
            const useBar0Fallback = obsQuotes !== undefined || input.useBar0ScoresForW1bDrop === true
            const scoreFor = (sym: string): number => {
              const stored = this.w1aScores.get(sym)
              if (stored !== undefined) return stored
              if (useBar0Fallback && (this.observedBar0Sc ?? this.bar0Sc) !== null) {
                const si = this.symbols.findIndex((meta) => meta.symbol === sym)
                const raw = si >= 0 ? (this.observedBar0Sc ?? this.bar0Sc)?.[si] : undefined
                if (raw !== undefined && Number.isFinite(raw)) return raw
              }
              return 0.0
            }
            oppOpen.sort((a, b) => {
              const sa = -dAm * scoreFor(a)
              const sb = -dAm * scoreFor(b)
              if (sb !== sa) return sb - sa
              if (!useBar0Fallback) return 0
              return (
                this.symbols.findIndex((meta) => meta.symbol === a) -
                this.symbols.findIndex((meta) => meta.symbol === b)
              )
            })
            const dropSym = oppOpen[oppOpen.length - 1]
            if (dropSym !== undefined) {
              orders.push({ action: 'EXIT', symbol: dropSym, tag: 'F3_W1B_DROP' })
              oppOpen = oppOpen.slice(0, -1)
            }
          }
          let domV = 0.0
          for (const s of domOpen) {
            const p = activeBySym.get(s)
            if (p !== undefined) domV += Math.abs(p.shares * p.markPrice)
          }
          let oppV = 0.0
          for (const s of oppOpen) {
            const p = activeBySym.get(s)
            if (p !== undefined) oppV += Math.abs(p.shares * p.markPrice)
          }
          const remG = Math.max(0.0, this.sizing.f3W1bGrossBudgetEquityFraction * this.equityUsd - (domV + oppV))
          const remN = Math.max(0.0, this.sizing.f3W1bNetBudgetEquityFraction * this.equityUsd - (domV - oppV))
          const dv = this.lastObservedDvol10Usd ?? this.dvol10(nSym)
          const sideEligible =
            obsQuotes === undefined || input.eligibleCandidate === undefined
              ? input.eligibleCandidate
              : (sym: string) => input.eligibleCandidate!(sym, dAm > 0 ? 'LONG' : 'SHORT')
          const ranked = this.rankEtfs(cm29, vm, valM, dv, obsQuotes, dAm, input.pinnedSymbols).filter(
            (e) => !activeBySym.has(e.sym),
          )
          const prefer = input.pinnedSymbols === undefined ? input.preferIndependent : undefined
          const etfs = selectRankedLegs(
            ranked,
            prefer === undefined ? 1 : ranked.length,
            sideEligible,
            input.pinnedSymbols,
          )
          const topEtf =
            prefer !== undefined && etfs[0] !== undefined
              ? prefer([{ leader: etfs[0], alternatives: etfs.slice(1) }], dAm > 0 ? 'LONG' : 'SHORT', positions)[0]
              : etfs[0]
          if (topEtf !== undefined) {
            const qNot = Math.min(this.sizing.etfCapUsd, remG, remN)
            const o = this.makeEnterOrder(
              topEtf.sym,
              dAm,
              qNot,
              topEtf.px,
              Math.min(90, this.policy.preNoonHoldMinutes - 28),
              'F3_W1B_ETF',
              this.policy.etfStopBps,
            )
            if (o !== null) orders.push(o)
          }
        }
      }
      return orders
    }

    if (
      this.policy.enableP2Mid &&
      (m === this.policy.p2MidEntryMinute ||
        (input.rollingEntry === true &&
          isRollingXenonMinute(m, this.flattenMin + this.policy.hardFlatBeforeCloseMinutes))) &&
      (input.rollingEntry === true || !this.p2Done) &&
      m < this.flattenMin - rollingXenonSchedule.minimumMinutesBeforeFlatten &&
      positions.length === 0
    ) {
      const cm = this.projectNum(input.cm)
      const vm = this.projectNum(input.vm)
      const c150 = this.projectNum(input.c150)
      const valM = this.projectBool(input.valM)
      const val150 = this.projectBool(input.val150)
      if (cm.length !== nSym || c150.length !== nSym || valM.length !== nSym || val150.length !== nSym) return orders
      // Preserve the P2 exit latch even on rolling checkpoints so P2_EXIT fires at the phase cutoff;
      // the entry guard above already bypasses `this.p2Done` when `rollingEntry === true`.
      this.p2Done = true

      this.lastObservedAtr10Bps = input.observedRanking === undefined ? null : this.observedAtr10Bps(nSym, 'p2')
      this.lastObservedDvol10Usd = input.observedRanking === undefined ? null : this.observedDvol10(nSym)
      const atr = this.lastObservedAtr10Bps ?? this.atr10Bps(nSym)
      const dv = this.lastObservedDvol10Usd ?? this.dvol10(nSym)
      const vsc = this.volScale(atr)
      this.lastObservedP2 = undefined
      this.lastSelectionExclusions = []

      if (input.observedRanking !== undefined) {
        const obsQuotes = this.projectObserved(input.observedRanking.quotes)
        const obsStats = this.projectObserved(input.observedRanking.windowStats)
        const obsTech =
          input.observedRanking.technicalCompleteness === undefined
            ? undefined
            : this.projectObserved(input.observedRanking.technicalCompleteness)
        if (
          obsQuotes.length !== nSym ||
          obsStats.length !== nSym ||
          (obsTech !== undefined && obsTech.length !== nSym)
        ) {
          return orders
        }
        const sessionTotalMinutes = input.totalMinutes ?? this.flattenMin + this.policy.hardFlatBeforeCloseMinutes
        const remainingHoldMinutes = effectiveXenonHoldMinutes({
          tag: 'P2_MID_SEMI',
          effectiveMinute: m,
          totalMinutes: sessionTotalMinutes,
        })
        const selected = selectObservedP2Candidates({
          policy: this.policy,
          symbols: this.symbols,
          cm,
          c150,
          valM,
          val150,
          atr,
          dvol: dv,
          observed: {
            quotes: obsQuotes,
            windowStats: obsStats,
            ...(obsTech === undefined ? {} : { technicalCompleteness: obsTech }),
            ...(input.observedRanking.feeContext === undefined ? {} : { feeContext: input.observedRanking.feeContext }),
          },
          remainingHoldMinutes,
          ...(input.eligibleObservedP2Order === undefined && input.preferIndependent !== undefined
            ? { preferIndependent: input.preferIndependent }
            : {}),
          ...(input.eligibleCandidate === undefined ? {} : { eligibleCandidate: input.eligibleCandidate }),
          ...(input.classifyIneligible === undefined ? {} : { classifyIneligible: input.classifyIneligible }),
          ...(input.pinnedSymbols === undefined ? {} : { pinnedSymbols: input.pinnedSymbols }),
        })
        this.lastRqBps = selected.rqBps
        this.lastRqBenchmarkAtr10Bps = selected.rqBenchmarkAtr10Bps
        this.lastObservedP2 = selected
        this.lastSelectionExclusions = selected.exclusions
        if (selected.side !== null) {
          const side = selected.side
          const budget = this.sizing.p2NetBudgetEquityFraction * this.equityUsd
          const makeCoreOrder = (leg: XenonObservedRankedCandidate, nU: number) =>
            this.makeEnterOrder(
              leg.sym,
              side,
              nU,
              leg.px,
              this.policy.p2MidHoldMinutes,
              leg.cluster === 'MEGACAP_TECH' ? 'P2_MID_MEGA' : 'P2_MID_SEMI',
              this.policy.p2StopBps,
            )
          const makeEtfOrder = (etf: XenonObservedRankedCandidate, nU: number) =>
            this.makeEnterOrder(
              etf.sym,
              side,
              nU,
              etf.px,
              this.policy.p2MidHoldMinutes,
              'P2_MID_ETF',
              this.policy.etfStopBps,
            )
          const selectLegs = (
            rankedCoreCandidates: readonly XenonObservedRankedCandidate[],
            rankedEtfCandidates: readonly XenonObservedRankedCandidate[],
          ) =>
            selectObservedP2BasketLegs({
              side,
              rankedCoreCandidates,
              rankedEtfCandidates,
              ...(input.preferIndependent === undefined ? {} : { preferIndependent: input.preferIndependent }),
            })
          let used = 0.0
          if (input.eligibleObservedP2Order === undefined) {
            let finalCoreLegs: readonly XenonObservedRankedCandidate[] = selected.coreLegs
            const finalEtfLegs: readonly XenonObservedRankedCandidate[] = selected.etfLegs
            if (input.rollingEntry === true && input.selectRollingCoreAlternative !== undefined) {
              const orderSide: XenonOrderSide = side > 0 ? 'LONG' : 'SHORT'
              let targetIdxForCheck = -1
              for (let i = 0; i < finalCoreLegs.length; i++) {
                if (finalCoreLegs[i]?.pinned !== true) targetIdxForCheck = i
              }
              const canRebuildWith = (altLeg: XenonObservedRankedCandidate): boolean => {
                if (targetIdxForCheck < 0) return false
                const candidateCoreLegs = finalCoreLegs
                  .map((entry, index) => (index === targetIdxForCheck ? altLeg : entry))
                  .toSorted(compareObservedP2Priority)
                let checkUsed = 0.0
                for (const entry of candidateCoreLegs) {
                  const nU = Math.min(this.sizing.p2EquityCapUsd * vsc, budget - checkUsed)
                  const o = makeCoreOrder(entry, nU)
                  if (o === null) return false
                  checkUsed += o.notionalUsd
                }
                return true
              }
              const replacement = input.selectRollingCoreAlternative({
                side: orderSide,
                controlCoreLegs: finalCoreLegs,
                rankedCoreCandidates: selected.rankedCoreCandidates,
                isCandidateEligible: canRebuildWith,
              })
              if (replacement !== null) {
                const targetIdx = finalCoreLegs.findIndex((leg) => leg.sym === replacement.replacedSymbol)
                const altLeg = selected.rankedCoreCandidates.find((leg) => leg.sym === replacement.alternativeSymbol)
                if (targetIdx >= 0 && altLeg !== undefined) {
                  const candidateCoreLegs = finalCoreLegs.map((leg, index) => (index === targetIdx ? altLeg : leg))
                  let rebuiltUsed = 0.0
                  let valid = true
                  for (const leg of candidateCoreLegs) {
                    const nU = Math.min(this.sizing.p2EquityCapUsd * vsc, budget - rebuiltUsed)
                    const o = makeCoreOrder(leg, nU)
                    if (o === null) {
                      valid = false
                      break
                    }
                    rebuiltUsed += o.notionalUsd
                  }
                  if (valid) {
                    finalCoreLegs = candidateCoreLegs.toSorted(compareObservedP2Priority)
                    const netSignalBpsBySymbol = new Map<string, number>()
                    for (const leg of [...finalCoreLegs, ...finalEtfLegs]) {
                      if (!leg.pinned) netSignalBpsBySymbol.set(leg.sym, side * leg.netRet30Bps)
                    }
                    this.lastObservedP2 = {
                      ...selected,
                      coreLegs: finalCoreLegs,
                      etfLegs: finalEtfLegs,
                      netSignalBpsBySymbol,
                    }
                  }
                }
              }
            }
            const plannedEntries: {
              readonly leg: XenonObservedRankedCandidate
              readonly order: XenonPlannedEnterOrder
            }[] = []
            for (const leg of finalCoreLegs) {
              const nU = Math.min(this.sizing.p2EquityCapUsd * vsc, budget - used)
              const o = makeCoreOrder(leg, nU)
              if (o !== null) {
                plannedEntries.push({ leg, order: o })
                used += o.notionalUsd
              }
            }
            for (const etf of finalEtfLegs) {
              const nU = Math.min(this.sizing.etfCapUsd * vsc, budget - used)
              const o = makeEtfOrder(etf, nU)
              if (o !== null) {
                plannedEntries.push({ leg: etf, order: o })
                used += o.notionalUsd
              }
            }
            plannedEntries.sort((a, b) => compareObservedP2Priority(a.leg, b.leg))
            for (const entry of plannedEntries) orders.push(entry.order)
          } else {
            const eligibleOrder = input.eligibleObservedP2Order
            const probeCap = Math.min(this.sizing.p2EquityCapUsd * vsc, budget)
            const etfProbeCap = Math.min(this.sizing.etfCapUsd * vsc, budget)
            const pinnedCoreOrders: XenonPlannedEnterOrder[] = []
            let pinnedCoreUsed = 0.0
            let pinnedCoreCount = 0
            const pinnedCoreClusters = new Map<XenonCluster, number>()
            for (const leg of selected.rankedCoreCandidates) {
              if (pinnedCoreCount >= OBSERVED_P2_RANKING_CONFIG.maxCoreLegs) break
              if (!leg.pinned) continue
              const count = pinnedCoreClusters.get(leg.cluster) ?? 0
              if (count >= OBSERVED_P2_RANKING_CONFIG.maxCoreLegsPerCluster) continue
              const o = makeCoreOrder(leg, Math.min(this.sizing.p2EquityCapUsd * vsc, budget - pinnedCoreUsed))
              if (o === null) continue
              pinnedCoreOrders.push(o)
              pinnedCoreUsed += o.notionalUsd
              pinnedCoreCount += 1
              pinnedCoreClusters.set(leg.cluster, count + 1)
            }

            const hasPinnedEtf = selected.rankedEtfCandidates.some((etf) => etf.pinned)
            const buildPinnedOrders = (
              coreUsedForEtf: number,
            ): {
              readonly pinnedOrders: XenonPlannedEnterOrder[]
              readonly pinnedEtfNotionalKey: string
            } => {
              if (!hasPinnedEtf) return { pinnedOrders: pinnedCoreOrders, pinnedEtfNotionalKey: '' }
              const pinnedOrders = [...pinnedCoreOrders]
              let pinnedEtfUsed = coreUsedForEtf
              let pinnedEtfCount = 0
              const notionals: string[] = []
              for (const etf of selected.rankedEtfCandidates) {
                if (pinnedEtfCount >= OBSERVED_P2_RANKING_CONFIG.maxEtfLegs) break
                if (!etf.pinned) continue
                const o = makeEtfOrder(etf, Math.min(this.sizing.etfCapUsd * vsc, budget - pinnedEtfUsed))
                if (o === null) continue
                pinnedOrders.push(o)
                pinnedEtfUsed += o.notionalUsd
                pinnedEtfCount += 1
                notionals.push(`${etf.sym}:${o.notionalMicros.toString()}`)
              }
              return { pinnedOrders, pinnedEtfNotionalKey: notionals.join(',') }
            }

            type SelectedPassResult = {
              readonly passCoreOrders: XenonPlannedEnterOrder[]
              readonly passCoreLegs: XenonObservedRankedCandidate[]
              readonly passEtfOrders: XenonPlannedEnterOrder[]
              readonly passEtfLegs: XenonObservedRankedCandidate[]
              readonly passExcluded: ReadonlySet<string>
              readonly passTested: Map<string, boolean>
              readonly passTestedEtf: Map<string, boolean>
              readonly passCoreUsed: number
              readonly passUsed: number
            }

            // Re-run peer preference and funding as a single decision on every exclusion
            // so unfundable independent alternatives never evict fundable orders and funded
            // dependent leaders yield to fundable independent alternatives.
            const runSelectedPass = (pinnedOrders: readonly XenonPlannedEnterOrder[]): SelectedPassResult => {
              const excluded = new Set<string>()
              const passTested = new Map<string, boolean>()
              const passTestedEtf = new Map<string, boolean>()
              const memo = new Map<string, boolean>()
              const checkEligible = (order: XenonPlannedEnterOrder): boolean => {
                const key = `${order.symbol}:${order.notionalMicros.toString()}`
                const cached = memo.get(key)
                if (cached !== undefined) return cached
                const ok = eligibleOrder(order, pinnedOrders)
                memo.set(key, ok)
                return ok
              }
              const maxIterations = selected.rankedCoreCandidates.length + selected.rankedEtfCandidates.length + 1
              for (let iter = 0; iter < maxIterations; iter++) {
                const availableCore = selected.rankedCoreCandidates.filter(
                  (leg) => leg.pinned || !excluded.has(leg.sym),
                )
                const availableEtf = selected.rankedEtfCandidates.filter((etf) => etf.pinned || !excluded.has(etf.sym))
                const { coreLegs, etfLegs } = selectLegs(availableCore, availableEtf)
                const passCoreOrders: XenonPlannedEnterOrder[] = []
                const passCoreLegs: XenonObservedRankedCandidate[] = []
                const passEtfOrders: XenonPlannedEnterOrder[] = []
                const passEtfLegs: XenonObservedRankedCandidate[] = []
                let passUsed = 0.0
                let failedSym: string | undefined

                for (const leg of coreLegs) {
                  const nU = Math.min(this.sizing.p2EquityCapUsd * vsc, budget - passUsed)
                  const o = makeCoreOrder(leg, nU)
                  if (o === null) {
                    if (leg.pinned) continue
                    if (nU === probeCap) passTested.set(leg.sym, false)
                    failedSym = leg.sym
                    break
                  }
                  if (!leg.pinned) {
                    const ok = checkEligible(o)
                    if (ok || nU === probeCap) passTested.set(leg.sym, ok)
                    if (!ok) {
                      failedSym = leg.sym
                      break
                    }
                  }
                  passCoreOrders.push(o)
                  passCoreLegs.push(leg)
                  passUsed += o.notionalUsd
                }

                const passCoreUsed = passUsed
                if (failedSym === undefined) {
                  for (const etf of etfLegs) {
                    const nU = Math.min(this.sizing.etfCapUsd * vsc, budget - passUsed)
                    const o = makeEtfOrder(etf, nU)
                    if (o === null) {
                      if (etf.pinned) continue
                      if (nU === etfProbeCap) passTestedEtf.set(etf.sym, false)
                      failedSym = etf.sym
                      break
                    }
                    if (!etf.pinned) {
                      const ok = checkEligible(o)
                      if (ok || nU === etfProbeCap) passTestedEtf.set(etf.sym, ok)
                      if (!ok) {
                        failedSym = etf.sym
                        break
                      }
                    }
                    passEtfOrders.push(o)
                    passEtfLegs.push(etf)
                    passUsed += o.notionalUsd
                  }
                }

                if (failedSym === undefined || excluded.has(failedSym)) {
                  return {
                    passCoreOrders,
                    passCoreLegs,
                    passEtfOrders,
                    passEtfLegs,
                    passExcluded: excluded,
                    passTested,
                    passTestedEtf,
                    passCoreUsed,
                    passUsed,
                  }
                }
                excluded.add(failedSym)
              }
              return {
                passCoreOrders: [],
                passCoreLegs: [],
                passEtfOrders: [],
                passEtfLegs: [],
                passExcluded: excluded,
                passTested,
                passTestedEtf,
                passCoreUsed: 0.0,
                passUsed: 0.0,
              }
            }

            let initialCoreUsedForEtf = pinnedCoreUsed
            if (hasPinnedEtf) {
              initialCoreUsedForEtf = 0.0
              for (const leg of selectLegs(selected.rankedCoreCandidates, selected.rankedEtfCandidates).coreLegs) {
                const o = makeCoreOrder(leg, Math.min(this.sizing.p2EquityCapUsd * vsc, budget - initialCoreUsedForEtf))
                if (o !== null) initialCoreUsedForEtf += o.notionalUsd
              }
            }

            // Reconcile pinned ETF planned notional against the actually admitted core usage
            // when unfundable core legs shrink core usage and enlarge the ETF's budget share.
            // If core admission cycles between ETF notionals, keep the earlier smaller-core
            // pass and verify each emitted non-pinned leg against its resulting ETF notional.
            let chosenPinned = buildPinnedOrders(initialCoreUsedForEtf)
            let chosen = runSelectedPass(chosenPinned.pinnedOrders)
            if (hasPinnedEtf) {
              const passByEtfKey = new Map([[chosenPinned.pinnedEtfNotionalKey, { pinned: chosenPinned, chosen }]])
              const maxReconcileIterations = selected.rankedCoreCandidates.length + 2
              for (let iter = 0; iter < maxReconcileIterations; iter++) {
                const actualPinned = buildPinnedOrders(chosen.passCoreUsed)
                if (actualPinned.pinnedEtfNotionalKey === chosenPinned.pinnedEtfNotionalKey) break
                const prior = passByEtfKey.get(actualPinned.pinnedEtfNotionalKey)
                if (prior !== undefined) {
                  const stablePinned = buildPinnedOrders(prior.chosen.passCoreUsed)
                  const stableCoreOrders: XenonPlannedEnterOrder[] = []
                  const stableCoreLegs: XenonObservedRankedCandidate[] = []
                  const stableExcluded = new Set(prior.chosen.passExcluded)
                  const stableTested = new Map(prior.chosen.passTested)
                  const stableTestedEtf = new Map(prior.chosen.passTestedEtf)
                  let stableCoreUsed = 0.0
                  for (let idx = 0; idx < prior.chosen.passCoreOrders.length; idx++) {
                    const leg = prior.chosen.passCoreLegs[idx]!
                    const order = prior.chosen.passCoreOrders[idx]!
                    const nU = Math.min(this.sizing.p2EquityCapUsd * vsc, budget - stableCoreUsed)
                    if (!leg.pinned) {
                      const ok = eligibleOrder(order, stablePinned.pinnedOrders)
                      if (ok || nU === probeCap) stableTested.set(leg.sym, ok)
                      if (!ok) {
                        stableExcluded.add(leg.sym)
                        continue
                      }
                    }
                    stableCoreOrders.push(order)
                    stableCoreLegs.push(leg)
                    stableCoreUsed += order.notionalUsd
                  }
                  const stableEtfOrders: XenonPlannedEnterOrder[] = []
                  const stableEtfLegs: XenonObservedRankedCandidate[] = []
                  let stableTotalUsed = stableCoreUsed
                  for (const etf of prior.chosen.passEtfLegs) {
                    const nU = Math.min(this.sizing.etfCapUsd * vsc, budget - stableTotalUsed)
                    const o = makeEtfOrder(etf, nU)
                    if (o === null) {
                      if (!etf.pinned) {
                        stableExcluded.add(etf.sym)
                        if (nU === etfProbeCap) stableTestedEtf.set(etf.sym, false)
                      }
                      continue
                    }
                    if (!etf.pinned) {
                      const ok = eligibleOrder(o, stablePinned.pinnedOrders)
                      if (ok || nU === etfProbeCap) stableTestedEtf.set(etf.sym, ok)
                      if (!ok) {
                        stableExcluded.add(etf.sym)
                        continue
                      }
                    }
                    stableEtfOrders.push(o)
                    stableEtfLegs.push(etf)
                    stableTotalUsed += o.notionalUsd
                  }
                  chosenPinned = buildPinnedOrders(stableCoreUsed)
                  chosen = {
                    passCoreOrders: stableCoreOrders,
                    passCoreLegs: stableCoreLegs,
                    passEtfOrders: stableEtfOrders,
                    passEtfLegs: stableEtfLegs,
                    passExcluded: stableExcluded,
                    passTested: stableTested,
                    passTestedEtf: stableTestedEtf,
                    passCoreUsed: stableCoreUsed,
                    passUsed: stableTotalUsed,
                  }
                  break
                }
                chosenPinned = actualPinned
                chosen = runSelectedPass(chosenPinned.pinnedOrders)
                passByEtfKey.set(chosenPinned.pinnedEtfNotionalKey, { pinned: chosenPinned, chosen })
              }
            }

            let admittedCoreLegs: readonly XenonObservedRankedCandidate[] = chosen.passCoreLegs
            const admittedEtfLegs = chosen.passEtfLegs
            let admittedCoreOrders: readonly XenonPlannedEnterOrder[] = chosen.passCoreOrders
            let admittedEtfOrders: readonly XenonPlannedEnterOrder[] = chosen.passEtfOrders
            const testedCoreEligibility = chosen.passTested
            const testedEtfEligibility = chosen.passTestedEtf
            const pinnedOrders = chosenPinned.pinnedOrders
            const orderSide: XenonOrderSide = side > 0 ? 'LONG' : 'SHORT'
            let rebuiltUsed = chosen.passUsed
            if (input.rollingEntry === true && input.selectRollingCoreAlternative !== undefined) {
              let targetIdxForCheck = -1
              for (let i = 0; i < admittedCoreLegs.length; i++) {
                if (admittedCoreLegs[i]?.pinned !== true) targetIdxForCheck = i
              }
              const canRebuildWith = (altLeg: XenonObservedRankedCandidate): boolean => {
                if (targetIdxForCheck < 0) return false
                const candidateCoreLegs = admittedCoreLegs
                  .map((entry, index) => (index === targetIdxForCheck ? altLeg : entry))
                  .toSorted(compareObservedP2Priority)
                let checkUsed = 0.0
                for (const entry of candidateCoreLegs) {
                  const nU = Math.min(this.sizing.p2EquityCapUsd * vsc, budget - checkUsed)
                  const o = makeCoreOrder(entry, nU)
                  if (o === null || (!entry.pinned && !eligibleOrder(o, pinnedOrders))) return false
                  checkUsed += o.notionalUsd
                }
                for (const etf of admittedEtfLegs) {
                  const nU = Math.min(this.sizing.etfCapUsd * vsc, budget - checkUsed)
                  const o = makeEtfOrder(etf, nU)
                  if (o === null || (!etf.pinned && !eligibleOrder(o, pinnedOrders))) return false
                  checkUsed += o.notionalUsd
                }
                return true
              }
              const replacement = input.selectRollingCoreAlternative({
                side: orderSide,
                controlCoreLegs: admittedCoreLegs,
                rankedCoreCandidates: selected.rankedCoreCandidates,
                isCandidateEligible: canRebuildWith,
              })
              if (replacement !== null) {
                const targetIdx = admittedCoreLegs.findIndex((leg) => leg.sym === replacement.replacedSymbol)
                const altLeg = selected.rankedCoreCandidates.find((leg) => leg.sym === replacement.alternativeSymbol)
                if (targetIdx >= 0 && altLeg !== undefined) {
                  const candidateCoreLegs = admittedCoreLegs
                    .map((leg, index) => (index === targetIdx ? altLeg : leg))
                    .toSorted(compareObservedP2Priority)
                  const nextCoreOrders: XenonPlannedEnterOrder[] = []
                  const nextEtfOrders: XenonPlannedEnterOrder[] = []
                  let nextUsed = 0.0
                  let valid = true
                  for (const leg of candidateCoreLegs) {
                    const nU = Math.min(this.sizing.p2EquityCapUsd * vsc, budget - nextUsed)
                    const o = makeCoreOrder(leg, nU)
                    if (o === null || (!leg.pinned && !eligibleOrder(o, pinnedOrders))) {
                      valid = false
                      break
                    }
                    nextCoreOrders.push(o)
                    nextUsed += o.notionalUsd
                  }
                  if (valid) {
                    for (const etf of admittedEtfLegs) {
                      const nU = Math.min(this.sizing.etfCapUsd * vsc, budget - nextUsed)
                      const o = makeEtfOrder(etf, nU)
                      if (o === null || (!etf.pinned && !eligibleOrder(o, pinnedOrders))) {
                        valid = false
                        break
                      }
                      nextEtfOrders.push(o)
                      nextUsed += o.notionalUsd
                    }
                  }
                  if (valid) {
                    admittedCoreLegs = candidateCoreLegs
                    admittedCoreOrders = nextCoreOrders
                    admittedEtfOrders = nextEtfOrders
                    rebuiltUsed = nextUsed
                  }
                }
              }
            }
            const admittedSyms = new Set([
              ...admittedCoreLegs.map((leg) => leg.sym),
              ...admittedEtfLegs.map((leg) => leg.sym),
            ])
            const fundingRejectedSyms = new Set<string>()
            for (const sym of chosen.passExcluded) {
              if (!admittedSyms.has(sym)) fundingRejectedSyms.add(sym)
            }
            const survivingCore = selected.rankedCoreCandidates.filter(
              (leg) => leg.pinned || !fundingRejectedSyms.has(leg.sym),
            )
            const survivingEtf = selected.rankedEtfCandidates.filter(
              (etf) => etf.pinned || !fundingRejectedSyms.has(etf.sym),
            )
            const { displacements: finalDisplacements } = selectLegs(survivingCore, survivingEtf)
            const preRankingExclusions = selected.exclusions.filter((entry) => entry.category !== 'RANK_DISPLACED')
            const fundingExclusions: ObservedP2SelectionExclusion[] = [...fundingRejectedSyms].map((sym) => ({
              symbol: sym,
              side: orderSide,
              category: 'FUNDING_REJECTION',
              stage: 'ORDER_FUNDING_GATE',
              detail: 'Excluded by observed P2 order funding or sizing gate',
            }))
            const finalExclusions: readonly ObservedP2SelectionExclusion[] = [
              ...preRankingExclusions,
              ...fundingExclusions,
              ...finalDisplacements,
            ]
            this.lastSelectionExclusions = finalExclusions
            const plannedEntries: {
              readonly leg: XenonObservedRankedCandidate
              readonly order: XenonPlannedEnterOrder
            }[] = []
            for (let idx = 0; idx < admittedCoreOrders.length; idx++) {
              plannedEntries.push({ leg: admittedCoreLegs[idx]!, order: admittedCoreOrders[idx]! })
            }
            for (let idx = 0; idx < admittedEtfOrders.length; idx++) {
              plannedEntries.push({ leg: admittedEtfLegs[idx]!, order: admittedEtfOrders[idx]! })
            }
            plannedEntries.sort((a, b) => compareObservedP2Priority(a.leg, b.leg))
            for (const entry of plannedEntries) orders.push(entry.order)
            used = rebuiltUsed

            const netSignalBpsBySymbol = new Map<string, number>()
            for (const leg of [...admittedCoreLegs, ...admittedEtfLegs]) {
              if (!leg.pinned) netSignalBpsBySymbol.set(leg.sym, side * leg.netRet30Bps)
            }
            let shortEligibilitySymbols = selected.shortEligibilitySymbols
            if (side < 0) {
              const coreBySym = new Map(selected.rankedCoreCandidates.map((leg) => [leg.sym, leg]))
              const etfBySym = new Map(selected.rankedEtfCandidates.map((leg) => [leg.sym, leg]))
              const admittedCoreSyms = new Set(admittedCoreLegs.map((leg) => leg.sym))
              const admittedEtfSyms = new Set(admittedEtfLegs.map((leg) => leg.sym))
              shortEligibilitySymbols = selected.shortEligibilitySymbols.filter((sym) => {
                const leg = coreBySym.get(sym)
                if (leg !== undefined) {
                  if (admittedCoreSyms.has(sym)) return true
                  const tested = testedCoreEligibility.get(sym)
                  if (tested !== undefined) return tested
                  const probeOrder = makeCoreOrder(leg, probeCap)
                  return probeOrder !== null && eligibleOrder(probeOrder, pinnedOrders)
                }
                const etf = etfBySym.get(sym)
                if (etf !== undefined) {
                  if (admittedEtfSyms.has(sym)) return true
                  const tested = testedEtfEligibility.get(sym)
                  if (tested !== undefined) return tested
                  const probeOrder = makeEtfOrder(etf, etfProbeCap)
                  return probeOrder !== null && eligibleOrder(probeOrder, pinnedOrders)
                }
                return true
              })
            }
            this.lastObservedP2 = {
              ...selected,
              coreLegs: admittedCoreLegs,
              etfLegs: admittedEtfLegs,
              shortEligibilitySymbols,
              netSignalBpsBySymbol,
              exclusions: finalExclusions,
            }
          }
        }
        return orders
      }

      const etfs = this.rankEtfs(cm, vm, valM, dv)

      let rqBps = 0.0
      let rqBenchmarkAtr10Bps: number | null = null
      const topEtf = etfs[0]
      if (topEtf !== undefined) {
        const qi = topEtf.si
        const c150Q = c150[qi]
        const cmQ = cm[qi]
        if (
          val150[qi] === true &&
          c150Q !== undefined &&
          cmQ !== undefined &&
          Number.isFinite(c150Q) &&
          c150Q > 0.0 &&
          Number.isFinite(cmQ)
        ) {
          rqBps = (cmQ / c150Q - 1.0) * 1e4
          rqBenchmarkAtr10Bps = atr[qi] ?? null
        } else {
          rqBps = computeMedianReturnBps(c150, cm, val150, valM)
        }
      } else {
        rqBps = computeMedianReturnBps(c150, cm, val150, valM)
      }
      this.lastRqBps = rqBps
      this.lastRqBenchmarkAtr10Bps = rqBenchmarkAtr10Bps

      if (Math.abs(rqBps) >= this.policy.p2MidMinReturnBps) {
        const side: 1 | -1 = rqBps > 0.0 ? 1 : -1
        const rankedSemis = this.rankSemis(cm, valM, atr)
        const unfilteredSemiSlots = rankedSemis.slice(0, 2)
        const semis = selectRankedLegs(rankedSemis, 2, input.eligibleCandidate, input.pinnedSymbols)
        const execEtf = selectRankedLegs(etfs, 1, input.eligibleCandidate, input.pinnedSymbols)[0]
        const budget = this.sizing.p2NetBudgetEquityFraction * this.equityUsd
        let used = 0.0
        for (let slot = 0; slot < Math.max(semis.length, unfilteredSemiSlots.length); slot++) {
          const nU = Math.min(this.sizing.p2EquityCapUsd * vsc, budget - used)
          const selected = semis[slot]
          const s = selected ?? unfilteredSemiSlots[slot]
          if (s === undefined) continue
          const o = this.makeEnterOrder(
            s.sym,
            side,
            nU,
            s.px,
            this.policy.p2MidHoldMinutes,
            'P2_MID_SEMI',
            this.policy.p2StopBps,
          )
          if (o !== null) {
            // Reserve omitted unfiltered semi slot notional so surviving ETF/batch-colliding plans match legacy sizing.
            if (selected !== undefined) orders.push(o)
            used += o.notionalUsd
          }
        }
        if (execEtf !== undefined) {
          const nU = Math.min(this.sizing.etfCapUsd * vsc, budget - used)
          const o = this.makeEnterOrder(
            execEtf.sym,
            side,
            nU,
            execEtf.px,
            this.policy.p2MidHoldMinutes,
            'P2_MID_ETF',
            this.policy.etfStopBps,
          )
          if (o !== null) {
            orders.push(o)
            used += o.notionalUsd
          }
        }
      }
      return orders
    }

    return orders
  }
}
