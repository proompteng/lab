import type { XenonIntradayCorePolicy } from './policy'
import type { XenonCluster, XenonOrderSide, XenonSymbolMeta } from './signals'

export const OBSERVED_P2_RANKING_CONFIG = Object.freeze({
  signalKind: 'recurring_time_of_day_eb_v1',
  lookbackSessions: 10,
  minPriorSessions: 5,
  maxPriorBoundaryGapMinutes: 5,
  minValidUniverseSymbols: 4,
  maxObservedSpreadBps: 25,
  minObservedSideTobUsd: 5_000,
  maxQuoteToBarDriftBps: 35,
  maxAdverseQuoteDriftBps: 10,
  minNetSignalBps: 10,
  minVolNormNetSignal: 0.05,
  maxCoreLegs: 2,
  maxCoreLegsPerCluster: 1,
  maxEtfLegs: 1,
  liqRefMultiple: 15,
} as const)

export const RECURRING_P2_ENTRY_MINUTES = Object.freeze([
  46, 61, 76, 91, 106, 121, 136, 151, 166, 181, 196, 211, 226, 241, 256, 271, 286, 301, 316,
] as const)

export const RECURRING_P2_EXIT_MINUTES = Object.freeze([194, 200, 209, 224, 239, 254, 269, 284, 299, 314, 329] as const)

export const RECURRING_P2_BOUNDARY_MINUTES: readonly number[] = Object.freeze(
  Array.from(new Set([...RECURRING_P2_ENTRY_MINUTES, ...RECURRING_P2_EXIT_MINUTES])).sort((a, b) => a - b),
)

export interface XenonP2HoldingWindow {
  readonly entryMinute: number
  readonly exitMinute: number
}

export const p2HoldingWindow = (originatingMinute: number, totalMinutes: number): XenonP2HoldingWindow | null => {
  if (
    !Number.isInteger(originatingMinute) ||
    originatingMinute < 0 ||
    !Number.isInteger(totalMinutes) ||
    totalMinutes < 60
  ) {
    return null
  }
  const maxEntryExclusive = Math.min(329, totalMinutes - 35)
  if (originatingMinute >= maxEntryExclusive) return null
  const entryMinute = originatingMinute + 1
  const exitMinute = Math.min(originatingMinute + 149, Math.min(329, totalMinutes - 10))
  return exitMinute > entryMinute ? { entryMinute, exitMinute } : null
}

/**
 * Extracts NY-minute-aligned P2 boundary prices from a completed session's 1m bars.
 * Entry minutes use the exact bar open when present; exit minutes use the exact bar close.
 * Missing boundary minutes use only a strictly causal backward close fallback within `maxGapMinutes`.
 */
export const extractRecurringWindowPrices = (
  bars: readonly (readonly [minuteIndex: number, open: number, close: number])[],
  sessionMinutes: number,
  maxGapMinutes: number = OBSERVED_P2_RANKING_CONFIG.maxPriorBoundaryGapMinutes,
): readonly (readonly [minuteOffset: number, price: number])[] => {
  if (!Number.isInteger(sessionMinutes) || sessionMinutes <= 0 || !Number.isInteger(maxGapMinutes) || maxGapMinutes < 0)
    return []
  const byMinute = new Map<number, { readonly open: number; readonly close: number }>()
  for (const [minuteIndex, open, close] of bars) {
    if (
      !Number.isInteger(minuteIndex) ||
      minuteIndex < 0 ||
      minuteIndex >= sessionMinutes ||
      !Number.isFinite(open) ||
      open <= 0 ||
      !Number.isFinite(close) ||
      close <= 0
    ) {
      continue
    }
    byMinute.set(minuteIndex, { open, close })
  }
  const fallbackClose = (minute: number): number | undefined => {
    for (let back = 1; back <= maxGapMinutes; back++) {
      const target = minute - back
      if (target < 0) break
      const prior = byMinute.get(target)
      if (prior !== undefined) return prior.close
    }
    return undefined
  }
  const prices = new Map<number, number>()
  for (const entryMinute of RECURRING_P2_ENTRY_MINUTES) {
    if (entryMinute >= sessionMinutes) continue
    const exact = byMinute.get(entryMinute)
    const price = exact !== undefined ? exact.open : fallbackClose(entryMinute)
    if (price !== undefined && Number.isFinite(price) && price > 0) prices.set(entryMinute, price)
  }
  for (const exitMinute of RECURRING_P2_EXIT_MINUTES) {
    if (exitMinute >= sessionMinutes) continue
    const exact = byMinute.get(exitMinute)
    const price = exact !== undefined ? exact.close : fallbackClose(exitMinute)
    if (price !== undefined && Number.isFinite(price) && price > 0) prices.set(exitMinute, price)
  }
  return Array.from(prices.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([offset, price]) => [offset, price] as const)
}

export interface XenonObservedQuote {
  readonly bidPrice: number
  readonly askPrice: number
  readonly midPrice: number
  readonly spreadBps: number
  readonly bidNotionalUsd: number
  readonly askNotionalUsd: number
}

export interface XenonRecurringPriorSession {
  readonly sessionMinutes: number
  readonly windowPricesBySymbol: readonly (ReadonlyMap<number, number> | null)[]
}

export interface XenonRecurringSymbolScore {
  readonly rawMeanBps: number
  readonly seBps: number
  readonly sessionCount: number
  readonly shrunkenSignalBps: number
}

export interface XenonRecurringScoreResult {
  readonly shrinkageLambda: number
  readonly validSymbolCount: number
  readonly scoresBySymbol: readonly (XenonRecurringSymbolScore | null)[]
}

export interface XenonObservedP2Input {
  readonly quotes: readonly (XenonObservedQuote | null)[]
  readonly recurringPriorSessions: readonly XenonRecurringPriorSession[]
}

interface ObservedLeg {
  readonly si: number
  readonly sym: string
  readonly cluster: XenonCluster
  readonly px: number
  readonly side: 1 | -1
}

export type XenonObservedRankedCandidate = ObservedLeg &
  (
    | { readonly pinned: true }
    | {
        readonly pinned: false
        readonly score: number
        readonly shrunkenSignalBps: number
        readonly netSignalBps: number
        readonly spreadBps: number
        readonly sideTobUsd: number
      }
  )

export interface XenonObservedP2Selection {
  readonly rqBps: number | null
  readonly rqBenchmarkAtr10Bps: number | null
  readonly side: 1 | -1 | null
  readonly coreLegs: readonly XenonObservedRankedCandidate[]
  readonly etfLegs: readonly XenonObservedRankedCandidate[]
  readonly shortEligibilitySymbols: readonly string[]
  readonly netSignalBpsBySymbol: ReadonlyMap<string, number>
}

const clip = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x))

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

export const isValidPositiveQuote = (quote: XenonObservedQuote | null | undefined): quote is XenonObservedQuote => {
  if (
    quote === null ||
    quote === undefined ||
    !Number.isFinite(quote.bidPrice) ||
    quote.bidPrice <= 0 ||
    !Number.isFinite(quote.askPrice) ||
    quote.askPrice < quote.bidPrice ||
    !Number.isFinite(quote.midPrice) ||
    quote.midPrice <= 0 ||
    !Number.isFinite(quote.spreadBps) ||
    quote.spreadBps < 0 ||
    !Number.isFinite(quote.bidNotionalUsd) ||
    quote.bidNotionalUsd <= 0 ||
    !Number.isFinite(quote.askNotionalUsd) ||
    quote.askNotionalUsd <= 0
  ) {
    return false
  }
  const expectedMid = 0.5 * (quote.bidPrice + quote.askPrice)
  if (!Number.isFinite(expectedMid) || expectedMid <= 0) return false
  if (Math.abs(quote.midPrice - expectedMid) > 1e-6 * expectedMid) return false
  const expectedSpreadBps = ((quote.askPrice - quote.bidPrice) / expectedMid) * 1e4
  if (!Number.isFinite(expectedSpreadBps) || Math.abs(quote.spreadBps - expectedSpreadBps) > 1e-4) return false
  return true
}

export const observedSideLiquidity = (
  quote: XenonObservedQuote | null | undefined,
  side: 1 | -1,
): { readonly halfSpreadBps: number; readonly sideTobUsd: number } | null => {
  if (!isValidPositiveQuote(quote)) return null
  const halfSpreadBps = quote.spreadBps * 0.5
  const sideTobUsd = side > 0 ? quote.askNotionalUsd : quote.bidNotionalUsd
  if (!Number.isFinite(halfSpreadBps) || halfSpreadBps < 0 || !Number.isFinite(sideTobUsd) || sideTobUsd <= 0) {
    return null
  }
  return { halfSpreadBps, sideTobUsd }
}

const compareRankedCandidates = (a: XenonObservedRankedCandidate, b: XenonObservedRankedCandidate): number => {
  if (a.pinned) return b.pinned ? a.si - b.si : -1
  if (b.pinned) return 1
  if (b.score !== a.score) return b.score - a.score
  if (b.netSignalBps !== a.netSignalBps) return b.netSignalBps - a.netSignalBps
  if (a.spreadBps !== b.spreadBps) return a.spreadBps - b.spreadBps
  if (b.sideTobUsd !== a.sideTobUsd) return b.sideTobUsd - a.sideTobUsd
  return a.si - b.si
}

const emptySelection = (
  rqBps: number | null,
  rqBenchmarkAtr10Bps: number | null,
  shortEligibilitySymbols: readonly string[] = [],
): XenonObservedP2Selection => ({
  rqBps,
  rqBenchmarkAtr10Bps,
  side: null,
  coreLegs: [],
  etfLegs: [],
  shortEligibilitySymbols,
  netSignalBpsBySymbol: new Map(),
})

const relativeBps = (price: number, reference: number) => (price * 10_000) / reference - 10_000

export const computeObservedAtr10Bps = (ranges: readonly number[], lookback: number): number | undefined => {
  if (!Number.isInteger(lookback) || lookback <= 0 || ranges.length < lookback) return undefined
  const tail = ranges.slice(-lookback)
  const latest = tail.at(-1)
  if (latest === undefined || !Number.isFinite(latest) || latest <= 0) return undefined
  const positive = tail.filter((range) => Number.isFinite(range) && range > 0)
  if (positive.length < Math.ceil(lookback / 2)) return undefined
  const med = medianFinite(positive)
  return Number.isFinite(med) && med > 20 ? med : undefined
}

/**
 * Computes cross-sectionally median-centered recurring time-of-day returns across
 * trailing completed sessions at `[entryMinute, exitMinute]`, then applies textbook
 * James-Stein / Empirical-Bayes shrinkage `lambda = max(0, 1 - V_noise / V_between)`.
 */
export const computeRecurringTimeOfDayScores = (input: {
  readonly policy: XenonIntradayCorePolicy
  readonly symbols: readonly XenonSymbolMeta[]
  readonly priorSessions: readonly XenonRecurringPriorSession[]
  readonly entryMinute: number
  readonly exitMinute: number
}): XenonRecurringScoreResult => {
  const { policy, symbols, priorSessions, entryMinute, exitMinute } = input
  const nSym = symbols.length
  const emptyScores = (): XenonRecurringScoreResult => ({
    shrinkageLambda: 0,
    validSymbolCount: 0,
    scoresBySymbol: Array.from({ length: nSym }, () => null),
  })
  if (!Number.isInteger(entryMinute) || !Number.isInteger(exitMinute) || entryMinute < 0 || exitMinute <= entryMinute) {
    return emptyScores()
  }

  const config = OBSERVED_P2_RANKING_CONFIG
  const approved = new Set(policy.candidateSymbols)
  const seen = new Set<string>()
  const candidateIndices: number[] = []
  for (const [si, meta] of symbols.entries()) {
    if (meta.candidateSymbol === false || !approved.has(meta.symbol)) continue
    if (seen.has(meta.symbol)) return emptyScores()
    seen.add(meta.symbol)
    candidateIndices.push(si)
  }

  const centeredBySymbol: number[][] = Array.from({ length: nSym }, () => [])
  const tail = priorSessions.slice(-config.lookbackSessions)
  for (const session of tail) {
    if (
      !Number.isInteger(session.sessionMinutes) ||
      session.sessionMinutes <= exitMinute ||
      session.windowPricesBySymbol.length !== nSym
    ) {
      continue
    }
    const dayRets: { readonly si: number; readonly retBps: number }[] = []
    for (const si of candidateIndices) {
      const priceMap = session.windowPricesBySymbol[si]
      if (priceMap === null || priceMap === undefined) continue
      const entryPx = priceMap.get(entryMinute)
      const exitPx = priceMap.get(exitMinute)
      if (
        entryPx === undefined ||
        exitPx === undefined ||
        !Number.isFinite(entryPx) ||
        entryPx <= 0 ||
        !Number.isFinite(exitPx) ||
        exitPx <= 0
      ) {
        continue
      }
      const retBps = relativeBps(exitPx, entryPx)
      if (Number.isFinite(retBps)) dayRets.push({ si, retBps })
    }
    if (dayRets.length < config.minValidUniverseSymbols) continue
    const med = medianFinite(dayRets.map((entry) => entry.retBps))
    if (!Number.isFinite(med)) continue
    for (const { si, retBps } of dayRets) {
      centeredBySymbol[si]!.push(retBps - med)
    }
  }

  const prelim: { readonly si: number; readonly rawMeanBps: number; readonly se2: number; readonly n: number }[] = []
  for (const si of candidateIndices) {
    const samples = centeredBySymbol[si]!
    const n = samples.length
    if (n < config.minPriorSessions || n < 2) continue
    let sum = 0
    for (const value of samples) sum += value
    const mean = sum / n
    let ss = 0
    for (const value of samples) {
      const diff = value - mean
      ss += diff * diff
    }
    const variance = ss / (n - 1)
    const se2 = variance / n
    if (!Number.isFinite(mean) || !Number.isFinite(se2) || se2 < 0) continue
    prelim.push({ si, rawMeanBps: mean, se2, n })
  }

  if (prelim.length < config.minValidUniverseSymbols) return emptyScores()
  let sumMeanSq = 0
  let sumSe2 = 0
  for (const row of prelim) {
    sumMeanSq += row.rawMeanBps * row.rawMeanBps
    sumSe2 += row.se2
  }
  const vBetween = sumMeanSq / prelim.length
  const vNoise = sumSe2 / prelim.length
  const shrinkageLambda =
    Number.isFinite(vBetween) && Number.isFinite(vNoise) && vBetween > 1e-12 ? Math.max(0, 1 - vNoise / vBetween) : 0

  const scoresBySymbol: (XenonRecurringSymbolScore | null)[] = Array.from({ length: nSym }, () => null)
  for (const row of prelim) {
    scoresBySymbol[row.si] = {
      rawMeanBps: row.rawMeanBps,
      seBps: Math.sqrt(row.se2),
      sessionCount: row.n,
      shrunkenSignalBps: shrinkageLambda * row.rawMeanBps,
    }
  }

  return {
    shrinkageLambda,
    validSymbolCount: prelim.length,
    scoresBySymbol,
  }
}

export const observedP2ContinuationRejection = (input: {
  readonly symbol: string
  readonly side: XenonOrderSide
  readonly endClose: number | undefined
  readonly quote: XenonObservedQuote | null | undefined
  readonly atrBps: number | undefined
  readonly shrunkenSignalBps: number | null | undefined
}): string | undefined => {
  const { symbol, side, endClose, quote, atrBps, shrunkenSignalBps } = input
  if (endClose === undefined || !Number.isFinite(endClose) || endClose <= 0) {
    return `Xenon target ${symbol} lacks valid completed bar evidence during grace`
  }
  const config = OBSERVED_P2_RANKING_CONFIG
  if (!isValidPositiveQuote(quote)) {
    return `Xenon target ${symbol} lacks a valid observed quote during grace`
  }
  // Cross-multiply before subtracting nearly equal prices: 23.97 / 24.03 is exactly 25bp.
  if (
    quote.askPrice * (20_000 - config.maxObservedSpreadBps) >
    quote.bidPrice * (20_000 + config.maxObservedSpreadBps)
  ) {
    return `Xenon target ${symbol} exceeds the ${config.maxObservedSpreadBps}bp observed spread limit during grace`
  }
  const sideSign = side === 'SHORT' ? -1 : 1
  const sideTobUsd = sideSign > 0 ? quote.askNotionalUsd : quote.bidNotionalUsd
  if (sideTobUsd < config.minObservedSideTobUsd) {
    return `Xenon target ${symbol} lacks required execution-side liquidity during grace`
  }
  const driftBps = relativeBps(quote.midPrice, endClose)
  if (!Number.isFinite(driftBps) || Math.abs(driftBps) > config.maxQuoteToBarDriftBps) {
    return `Xenon target ${symbol} quote-to-bar drift exceeds ${config.maxQuoteToBarDriftBps}bp during grace`
  }
  if (sideSign * driftBps < -config.maxAdverseQuoteDriftBps) {
    return `Xenon target ${symbol} adverse quote drift exceeds ${config.maxAdverseQuoteDriftBps}bp during grace`
  }
  if (atrBps === undefined || !Number.isFinite(atrBps) || atrBps <= 0) {
    return `Xenon target ${symbol} lacks valid volatility evidence during grace`
  }
  if (
    shrunkenSignalBps === undefined ||
    shrunkenSignalBps === null ||
    !Number.isFinite(shrunkenSignalBps) ||
    sideSign * shrunkenSignalBps <= 0
  ) {
    return `Xenon target ${symbol} lacks confirming recurring time-of-day signal during grace`
  }
  const netSignalBps = sideSign * shrunkenSignalBps - 2 * quote.spreadBps
  if (!Number.isFinite(netSignalBps) || netSignalBps < config.minNetSignalBps) {
    return `Xenon target ${symbol} no longer confirms the ${config.minNetSignalBps}bp net recurring signal during grace`
  }
  const volNormNetSignal = netSignalBps / Math.max(atrBps, 50)
  if (!Number.isFinite(volNormNetSignal) || volNormNetSignal < config.minVolNormNetSignal) {
    return `Xenon target ${symbol} net recurring signal falls below volatility floor during grace`
  }
  return undefined
}

export const selectObservedP2Candidates = (input: {
  readonly policy: XenonIntradayCorePolicy
  readonly symbols: readonly XenonSymbolMeta[]
  readonly originatingMinute: number
  readonly totalMinutes: number
  readonly cm: readonly number[]
  readonly valM: readonly boolean[]
  readonly atr: readonly number[]
  readonly observed: XenonObservedP2Input
  readonly eligibleCandidate?: (symbol: string, side: XenonOrderSide) => boolean
  readonly pinnedSymbols?: ReadonlySet<string>
  readonly pinnedSides?: ReadonlyMap<string, XenonOrderSide>
}): XenonObservedP2Selection => {
  const {
    policy,
    symbols,
    originatingMinute,
    totalMinutes,
    cm,
    valM,
    atr,
    observed,
    eligibleCandidate,
    pinnedSymbols,
    pinnedSides,
  } = input
  const nSym = symbols.length
  if (
    !Number.isFinite(policy.minOrderNotionalUsd) ||
    policy.minOrderNotionalUsd <= 0 ||
    cm.length !== nSym ||
    valM.length !== nSym ||
    atr.length !== nSym ||
    observed.quotes.length !== nSym
  ) {
    return emptySelection(null, null)
  }

  const window = p2HoldingWindow(originatingMinute, totalMinutes)
  if (window === null) return emptySelection(null, null)

  const recurring = computeRecurringTimeOfDayScores({
    policy,
    symbols,
    priorSessions: observed.recurringPriorSessions,
    entryMinute: window.entryMinute,
    exitMinute: window.exitMinute,
  })
  const config = OBSERVED_P2_RANKING_CONFIG
  if (recurring.validSymbolCount < config.minValidUniverseSymbols) {
    return emptySelection(null, null)
  }

  const approved = new Set(policy.candidateSymbols)
  const seen = new Set<string>()
  const corePool: XenonObservedRankedCandidate[] = []
  const etfPool: XenonObservedRankedCandidate[] = []
  const shortEligibilitySymbols: string[] = []
  let topSignalBps: number | null = null
  let topBenchmarkAtrBps: number | null = null
  const logDenom = Math.log1p(config.liqRefMultiple)

  for (const [si, meta] of symbols.entries()) {
    if (meta.candidateSymbol === false || !approved.has(meta.symbol)) continue
    if (seen.has(meta.symbol)) return emptySelection(null, null)
    seen.add(meta.symbol)
    const px = cm[si]
    if (valM[si] !== true || px === undefined || !Number.isFinite(px) || px <= 0) continue

    const scoreEntry = recurring.scoresBySymbol[si]
    const atrBps = atr[si]
    if (
      meta.cluster === 'BROAD_INDEX' &&
      scoreEntry !== null &&
      scoreEntry !== undefined &&
      atrBps !== undefined &&
      Number.isFinite(atrBps) &&
      atrBps > 0 &&
      (topBenchmarkAtrBps === null || Math.abs(scoreEntry.shrunkenSignalBps) > Math.abs(topSignalBps ?? 0))
    ) {
      topBenchmarkAtrBps = atrBps
    }
    if (scoreEntry !== null && scoreEntry !== undefined && Number.isFinite(scoreEntry.shrunkenSignalBps)) {
      if (topSignalBps === null || Math.abs(scoreEntry.shrunkenSignalBps) > Math.abs(topSignalBps)) {
        topSignalBps = scoreEntry.shrunkenSignalBps
      }
    }

    const pinned = pinnedSymbols?.has(meta.symbol) === true
    if (pinned) {
      const explicitSide = pinnedSides?.get(meta.symbol)
      const side: 1 | -1 =
        scoreEntry !== null &&
        scoreEntry !== undefined &&
        Number.isFinite(scoreEntry.shrunkenSignalBps) &&
        scoreEntry.shrunkenSignalBps !== 0
          ? scoreEntry.shrunkenSignalBps > 0
            ? 1
            : -1
          : explicitSide === 'SHORT'
            ? -1
            : 1
      const pool = meta.cluster === 'BROAD_INDEX' ? etfPool : corePool
      pool.push({ si, sym: meta.symbol, cluster: meta.cluster, px, side, pinned: true })
      continue
    }

    if (scoreEntry === null || scoreEntry === undefined || !Number.isFinite(scoreEntry.shrunkenSignalBps)) continue
    if (scoreEntry.shrunkenSignalBps === 0) continue
    const quote = observed.quotes[si]
    if (!isValidPositiveQuote(quote)) continue
    // Cross-multiply before subtracting nearly equal prices: 23.97 / 24.03 is exactly 25bp.
    if (
      quote.askPrice * (20_000 - config.maxObservedSpreadBps) >
      quote.bidPrice * (20_000 + config.maxObservedSpreadBps)
    ) {
      continue
    }
    const driftBps = relativeBps(quote.midPrice, px)
    if (!Number.isFinite(driftBps) || Math.abs(driftBps) > config.maxQuoteToBarDriftBps) continue
    if (atrBps === undefined || !Number.isFinite(atrBps) || atrBps <= 0) continue

    const side: 1 | -1 = scoreEntry.shrunkenSignalBps > 0 ? 1 : -1
    const orderSide: XenonOrderSide = side > 0 ? 'LONG' : 'SHORT'
    if (side * driftBps < -config.maxAdverseQuoteDriftBps) continue
    const sideTobUsd = side > 0 ? quote.askNotionalUsd : quote.bidNotionalUsd
    if (sideTobUsd < config.minObservedSideTobUsd) continue

    const netSignalBps = Math.abs(scoreEntry.shrunkenSignalBps) - 2 * quote.spreadBps
    if (!Number.isFinite(netSignalBps) || netSignalBps < config.minNetSignalBps) continue
    const volBps = Math.max(atrBps, 50)
    const volNormNetSignal = netSignalBps / volBps
    if (!Number.isFinite(volNormNetSignal) || volNormNetSignal < config.minVolNormNetSignal) continue
    if (eligibleCandidate !== undefined && eligibleCandidate(meta.symbol, orderSide) !== true) continue

    const liqFactor = clip(Math.log1p(sideTobUsd / policy.minOrderNotionalUsd) / logDenom, 0.35, 1.0)
    const score = volNormNetSignal * liqFactor
    if (!Number.isFinite(score) || score <= 0) continue

    const etf = meta.cluster === 'BROAD_INDEX'
    if (side < 0) shortEligibilitySymbols.push(meta.symbol)
    const pool = etf ? etfPool : corePool
    pool.push({
      si,
      sym: meta.symbol,
      cluster: meta.cluster,
      px,
      side,
      score,
      shrunkenSignalBps: scoreEntry.shrunkenSignalBps,
      netSignalBps,
      spreadBps: quote.spreadBps,
      sideTobUsd,
      pinned: false,
    })
  }

  const coreLegs: XenonObservedRankedCandidate[] = []
  const clusterCounts = new Map<XenonCluster, number>()
  for (const candidate of corePool.sort(compareRankedCandidates)) {
    if (coreLegs.length >= config.maxCoreLegs) break
    const count = clusterCounts.get(candidate.cluster) ?? 0
    if (count >= config.maxCoreLegsPerCluster) continue
    coreLegs.push(candidate)
    clusterCounts.set(candidate.cluster, count + 1)
  }
  const etfLegs = etfPool.sort(compareRankedCandidates).slice(0, config.maxEtfLegs)
  const netSignalBpsBySymbol = new Map<string, number>()
  let primary: XenonObservedRankedCandidate | undefined
  for (const leg of [...coreLegs, ...etfLegs]) {
    if (primary === undefined) primary = leg
    if (!leg.pinned) {
      netSignalBpsBySymbol.set(leg.sym, leg.side * leg.netSignalBps)
    }
  }
  const rqBps = primary !== undefined && !primary.pinned ? primary.shrunkenSignalBps : topSignalBps
  const filteredShortPeers = shortEligibilitySymbols.filter((sym) => {
    const pinnedSide = pinnedSides?.get(sym)
    return pinnedSide === undefined
  })

  return {
    rqBps,
    rqBenchmarkAtr10Bps: topBenchmarkAtrBps,
    side: primary?.side ?? null,
    coreLegs,
    etfLegs,
    shortEligibilitySymbols: filteredShortPeers,
    netSignalBpsBySymbol,
  }
}
