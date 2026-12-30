import { OBSERVED_P2_RANKING_CONFIG } from './observed-ranking'
import type { XenonSymbolMeta } from './signals'

/**
 * Immutable specification for the pre-registered F3 opening market-neutral value-pair challenger.
 * Verdict on 2016-2023 DEV (5m) and 2024-2025 OOS (1m): FALSIFIED (7/7 gate checks failed).
 * Retained strictly as the exact reproducible source interface on the unmerged challenger branch.
 */
export const F3_VALUE_PAIR_SPEC = Object.freeze({
  benchmark: 'prev_close',
  commonShock: 'cross_sectional_median',
  riskNormalization: 'atr10_bps_floor_50',
  sign: -1,
  direction: 'REVERSAL',
  minValidNonEtfSymbols: OBSERVED_P2_RANKING_CONFIG.minValidUniverseSymbols,
} as const)

export interface F3OpeningScoreResult {
  readonly mktDispBps: number | null
  readonly scores: readonly number[]
}

const medianFinite = (values: readonly number[]): number => {
  const finite: number[] = []
  for (const value of values) {
    if (Number.isFinite(value)) finite.push(value)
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

/**
 * Computes strictly as-of, common-shock-neutralized, ATR-normalized opening displacement scores
 * against the single prior-session close benchmark (`prevClose`).
 *
 * Sign convention (pre-registered REVERSAL, sign = -1):
 * - Positive score: dislocated below common market shock -> LONG (`F3_W1A_L`)
 * - Negative score: dislocated above common market shock -> SHORT (`F3_W1A_S`)
 *
 * Fails closed (`NaN` per symbol, or all `NaN` when fewer than 4 valid non-ETF symbols exist)
 * with zero silent fallback to session open `o0`.
 */
export const computeObservedF3OpeningScores = (input: {
  readonly symbols: readonly XenonSymbolMeta[]
  readonly prevClose: readonly (number | null)[] | null
  readonly cm: readonly number[]
  readonly okOpen: readonly boolean[]
  readonly atr: readonly number[]
}): F3OpeningScoreResult => {
  const { symbols, prevClose, cm, okOpen, atr } = input
  const nSym = symbols.length
  const emptyScores = Array.from({ length: nSym }, (): number => Number.NaN)
  if (
    prevClose === null ||
    prevClose.length !== nSym ||
    cm.length !== nSym ||
    okOpen.length !== nSym ||
    atr.length !== nSym
  ) {
    return { mktDispBps: null, scores: emptyScores }
  }

  const dispBps = Array.from({ length: nSym }, (): number => Number.NaN)
  const validDisps: number[] = []
  for (let i = 0; i < nSym; i++) {
    const meta = symbols[i]
    if (meta === undefined || meta.cluster === 'BROAD_INDEX' || meta.candidateSymbol === false) continue
    if (okOpen[i] !== true) continue
    const pc = prevClose[i]
    const px = cm[i]
    const atrSi = atr[i]
    if (
      pc === null ||
      pc === undefined ||
      px === undefined ||
      atrSi === undefined ||
      !Number.isFinite(pc) ||
      pc <= 0 ||
      !Number.isFinite(px) ||
      px <= 0 ||
      !Number.isFinite(atrSi) ||
      atrSi <= 0
    ) {
      continue
    }
    const d = (px / pc - 1.0) * 1e4
    if (!Number.isFinite(d)) continue
    dispBps[i] = d
    validDisps.push(d)
  }

  if (validDisps.length < F3_VALUE_PAIR_SPEC.minValidNonEtfSymbols) {
    return { mktDispBps: null, scores: emptyScores }
  }

  const mktDispBps = medianFinite(validDisps)
  if (!Number.isFinite(mktDispBps)) {
    return { mktDispBps: null, scores: emptyScores }
  }

  const scores = Array.from({ length: nSym }, (): number => Number.NaN)
  for (let i = 0; i < nSym; i++) {
    const d = dispBps[i]
    const atrSi = atr[i]
    if (d !== undefined && Number.isFinite(d) && atrSi !== undefined && Number.isFinite(atrSi) && atrSi > 0) {
      scores[i] = F3_VALUE_PAIR_SPEC.sign * ((d - mktDispBps) / Math.max(atrSi, 50.0))
    }
  }
  return { mktDispBps, scores }
}

/**
 * Selects a single liquidity-feasible matched F3 pair (1 LONG + 1 SHORT) maximizing `score[L] - score[S]`.
 * Unpinned legs must sit strictly on opposite sides of the common market shock (`score[L] > 0`, `score[S] < 0`).
 * Pinned fills are preserved and paired only with a distinct opposite leg satisfying `score[L] > score[S]`.
 */
export const selectObservedF3ValuePair = (input: {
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
    const sa = scores[a] ?? Number.NEGATIVE_INFINITY
    const sb = scores[b] ?? Number.NEGATIVE_INFINITY
    if (sb !== sa) return sb - sa
    const la = longLiqScores?.[a] ?? 0
    const lb = longLiqScores?.[b] ?? 0
    return lb !== la ? lb - la : a - b
  }
  const sortByScAsc = (a: number, b: number) => {
    const sa = scores[a] ?? Number.POSITIVE_INFINITY
    const sb = scores[b] ?? Number.POSITIVE_INFINITY
    if (sa !== sb) return sa - sb
    const la = shortLiqScores?.[a] ?? 0
    const lb = shortLiqScores?.[b] ?? 0
    return lb !== la ? lb - la : b - a
  }

  const pinnedLongSet = new Set(pinnedLongs)
  const pinnedShortSet = new Set(pinnedShorts)
  const pinnedLong = pinnedLongs[0]
  const pinnedShort = pinnedShorts[0]

  const longIdx =
    pinnedLong ??
    longElig
      .filter((si) => {
        if (pinnedShortSet.has(si)) return false
        const s = scores[si]
        return s !== undefined && Number.isFinite(s) && s > 0
      })
      .sort(sortByScDesc)[0]
  const shortIdx =
    pinnedShort ??
    shortElig
      .filter((si) => {
        if (pinnedLongSet.has(si)) return false
        const s = scores[si]
        return s !== undefined && Number.isFinite(s) && s < 0
      })
      .sort(sortByScAsc)[0]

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
    !(longSc > shortSc) ||
    (pinnedLong === undefined && !(longSc > 0)) ||
    (pinnedShort === undefined && !(shortSc < 0))
  ) {
    return { longs: [], shorts: [] }
  }
  return { longs: [longIdx], shorts: [shortIdx] }
}
