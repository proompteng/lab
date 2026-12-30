import type { XenonIntradayCorePolicy } from './policy'
import type { XenonCluster, XenonOrderSide, XenonSymbolMeta } from './signals'

export const OBSERVED_P2_RANKING_CONFIG = Object.freeze({
  selectorModel: 'opening-repricing-v1' as const,
  minValidUniverseSymbols: 4,
  minBenchmarkReturnBps: 10,
  maxObservedSpreadBps: 25,
  minObservedSideTobUsd: 5_000,
  maxQuoteToBarDriftBps: 35,
  maxAdverseQuoteDriftBps: 10,
  minNetSignalBps: 10,
  minVolNormNetSignal: 0.05,
  maxRecentReversalAbsBps: 8,
  maxRecentReversalFraction: 0.25,
  maxAdverseVwapOffsetBps: 5,
  maxCoreLegs: 2,
  maxCoreLegsPerCluster: 1,
  maxEtfLegs: 1,
  liqRefMultiple: 15,
  maxSettlementCalendarDays: 5,
  maxUnverifiedOvernightGapFraction: 0.2,
  openingBarMaxMinute: 4,
  openingPhaseMinEndMinute: 25,
  openingPhaseEndMinute: 29,
  minLargeGapBps: 50,
  minLargeGapAtrMultiple: 0.35,
  maxRelativeGapRejectionAtrMultiple: 0.1,
  minRthNetProgressBps: 10,
  minVolNormRthProgress: 0.05,
  minSessionParticipationRatio: 0.35,
  participationRefRatio: 1.5,
} as const)

export type XenonObservedSettlementStatus = 'VALID' | 'MISSING' | 'STALE' | 'UNVERIFIED_SPLIT'

export interface XenonObservedSessionPath {
  readonly sessionOpen: number
  readonly open30Close: number
  readonly sessionDollarVolumeUsd: number
  readonly elapsedMinutes: number
  readonly prevClose: number | null
  readonly settlementStatus: XenonObservedSettlementStatus
}

export interface XenonObservedQuote {
  readonly bidPrice: number
  readonly askPrice: number
  readonly midPrice: number
  readonly spreadBps: number
  readonly bidNotionalUsd: number
  readonly askNotionalUsd: number
}

export interface XenonObservedBarWindowStats {
  readonly retRecentBps: number | null
  readonly windowVwap: number | null
  readonly windowDollarVolumeUsd: number
  readonly pathEfficiency: number | null
}

export interface XenonObservedP2Input {
  readonly quotes: readonly (XenonObservedQuote | null)[]
  readonly windowStats: readonly (XenonObservedBarWindowStats | null)[]
  readonly sessionPaths: readonly (XenonObservedSessionPath | null)[]
}

export type XenonObservedRepricingEvidence =
  | {
      readonly admitted: true
      readonly rthRetBps: number
      readonly open30RetBps: number
      readonly gapBps: number | null
      readonly rvolSession: number
      readonly rthProgressZ: number
      readonly relRthProgressZ: number
      readonly open30ProgressZ: number
      readonly openConfirmFactor: number
      readonly participationFactor: number
      readonly gapFollowFactor: number
    }
  | {
      readonly admitted: false
      readonly rejectionReason: string
    }

interface ObservedLeg {
  readonly si: number
  readonly sym: string
  readonly cluster: XenonCluster
  readonly px: number
}

interface ObservedOpportunity extends ObservedLeg {
  readonly retBps: number
  readonly rthRetBps: number | null
  readonly gapBps: number | null
  readonly sessionPath: XenonObservedSessionPath | null
  readonly atrBps: number
  readonly dvolUsd: number
  readonly windowDollarVolumeUsd: number
  readonly pathEfficiency: number
  readonly spreadBps: number
  readonly sideTobUsd: number
}

export type XenonObservedRankedCandidate = ObservedLeg &
  (
    | { readonly pinned: true }
    | {
        readonly pinned: false
        readonly score: number
        readonly netRet30Bps: number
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

const isValidObservedWindowStats = (
  stats: XenonObservedBarWindowStats | null | undefined,
): stats is XenonObservedBarWindowStats & { readonly pathEfficiency: number } => {
  if (stats === null || stats === undefined) return false
  if (!Number.isFinite(stats.windowDollarVolumeUsd) || stats.windowDollarVolumeUsd <= 0) return false
  if (stats.retRecentBps !== null && !Number.isFinite(stats.retRecentBps)) return false
  if (stats.windowVwap !== null && (!Number.isFinite(stats.windowVwap) || stats.windowVwap <= 0)) return false
  if (
    stats.pathEfficiency === null ||
    !Number.isFinite(stats.pathEfficiency) ||
    stats.pathEfficiency < 0 ||
    stats.pathEfficiency > 1 + 1e-6
  ) {
    return false
  }
  return true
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
  if (b.netRet30Bps !== a.netRet30Bps) return b.netRet30Bps - a.netRet30Bps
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

const parseIsoDateUtcMs = (value: string): number | null => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
  const ms = Date.parse(`${value}T00:00:00.000Z`)
  if (!Number.isFinite(ms)) return null
  return new Date(ms).toISOString().slice(0, 10) === value ? ms : null
}

const isSettlementStatus = (value: unknown): value is XenonObservedSettlementStatus =>
  value === 'VALID' || value === 'MISSING' || value === 'STALE' || value === 'UNVERIFIED_SPLIT'

export const resolveObservedSettlementStatus = (input: {
  readonly prevSessionDate: string | null | undefined
  readonly sessionDate: string
  readonly prevClose: number | null | undefined
  readonly sessionOpen: number
  readonly calendarSessionDates: readonly string[]
}): XenonObservedSettlementStatus => {
  const { prevSessionDate, sessionDate, prevClose, sessionOpen, calendarSessionDates } = input
  if (
    prevClose === undefined ||
    prevClose === null ||
    !Number.isFinite(prevClose) ||
    prevClose <= 0 ||
    !Number.isFinite(sessionOpen) ||
    sessionOpen <= 0
  ) {
    return 'MISSING'
  }
  const currMs = parseIsoDateUtcMs(sessionDate)
  const prevMs =
    prevSessionDate === undefined || prevSessionDate === null ? null : parseIsoDateUtcMs(prevSessionDate)
  if (currMs === null || prevMs === null || prevMs >= currMs) {
    return 'STALE'
  }
  const calendarDayGap = (currMs - prevMs) / 86_400_000
  if (calendarDayGap <= 0 || calendarDayGap > OBSERVED_P2_RANKING_CONFIG.maxSettlementCalendarDays) {
    return 'STALE'
  }
  if (
    calendarSessionDates.some((date) => date > prevSessionDate! && date < sessionDate)
  ) {
    return 'STALE'
  }
  if (
    Math.abs(sessionOpen - prevClose) >=
    OBSERVED_P2_RANKING_CONFIG.maxUnverifiedOvernightGapFraction * prevClose
  ) {
    return 'UNVERIFIED_SPLIT'
  }
  return 'VALID'
}

export const isValidObservedSessionPath = (
  path: XenonObservedSessionPath | null | undefined,
): path is XenonObservedSessionPath => {
  if (path === null || path === undefined) return false
  if (
    !Number.isFinite(path.sessionOpen) ||
    path.sessionOpen <= 0 ||
    !Number.isFinite(path.open30Close) ||
    path.open30Close <= 0 ||
    !Number.isFinite(path.sessionDollarVolumeUsd) ||
    path.sessionDollarVolumeUsd <= 0 ||
    !Number.isInteger(path.elapsedMinutes) ||
    path.elapsedMinutes <= 0 ||
    !isSettlementStatus(path.settlementStatus)
  ) {
    return false
  }
  if (path.settlementStatus === 'VALID') {
    if (path.prevClose === null || !Number.isFinite(path.prevClose) || path.prevClose <= 0) return false
    if (
      Math.abs(path.sessionOpen - path.prevClose) >=
      OBSERVED_P2_RANKING_CONFIG.maxUnverifiedOvernightGapFraction * path.prevClose
    ) {
      return false
    }
  }
  return true
}

const isRejectedLargeGap = (gapBps: number | null, side: 1 | -1, volBps: number, rthRetBps: number): boolean => {
  if (gapBps === null || !Number.isFinite(gapBps)) return false
  const signedGap = side * gapBps
  return (
    signedGap >= OBSERVED_P2_RANKING_CONFIG.minLargeGapBps &&
    signedGap / volBps >= OBSERVED_P2_RANKING_CONFIG.minLargeGapAtrMultiple &&
    side * rthRetBps <= 0
  )
}

export const evaluateObservedRepricingEvidence = (input: {
  readonly symbol: string
  readonly side: 1 | -1
  readonly px: number
  readonly spreadBps: number
  readonly atrBps: number
  readonly dvolUsd: number | undefined
  readonly isEtf: boolean
  readonly sessionPath: XenonObservedSessionPath | null | undefined
  readonly benchGapBps: number | null
  readonly benchRthRetBps: number | null
}): XenonObservedRepricingEvidence => {
  const { symbol, side, px, spreadBps, atrBps, dvolUsd, isEtf, sessionPath, benchGapBps, benchRthRetBps } = input
  const config = OBSERVED_P2_RANKING_CONFIG
  if (!isValidObservedSessionPath(sessionPath)) {
    return { admitted: false, rejectionReason: `Xenon target ${symbol} lacks valid regular-session opening path` }
  }
  if (sessionPath.settlementStatus === 'UNVERIFIED_SPLIT') {
    return {
      admitted: false,
      rejectionReason: `Xenon target ${symbol} has an unverified overnight gap / split jump`,
    }
  }
  if (dvolUsd === undefined || !Number.isFinite(dvolUsd) || dvolUsd <= 0) {
    return {
      admitted: false,
      rejectionReason: `Xenon target ${symbol} lacks prior dollar-volume participation baseline`,
    }
  }
  const rvolSession = sessionPath.sessionDollarVolumeUsd / sessionPath.elapsedMinutes / (dvolUsd / 390)
  if (!Number.isFinite(rvolSession) || rvolSession < config.minSessionParticipationRatio) {
    return {
      admitted: false,
      rejectionReason: `Xenon target ${symbol} lacks minimum regular-session participation`,
    }
  }
  const volBps = Math.max(atrBps, 50)
  const rthRetBps = relativeBps(px, sessionPath.sessionOpen)
  const open30RetBps = relativeBps(sessionPath.open30Close, sessionPath.sessionOpen)
  if (!Number.isFinite(rthRetBps) || !Number.isFinite(open30RetBps)) {
    return { admitted: false, rejectionReason: `Xenon target ${symbol} lacks valid regular-session opening path` }
  }
  const gapBps =
    sessionPath.settlementStatus === 'VALID' && sessionPath.prevClose !== null
      ? relativeBps(sessionPath.sessionOpen, sessionPath.prevClose)
      : null
  if (isRejectedLargeGap(gapBps, side, volBps, rthRetBps)) {
    return {
      admitted: false,
      rejectionReason: `Xenon target ${symbol} rejected its large overnight gap during regular trading`,
    }
  }
  const relGapBps = !isEtf && gapBps !== null && benchGapBps !== null ? gapBps - benchGapBps : gapBps
  const relRthRetBps = isEtf || benchRthRetBps === null ? 0 : rthRetBps - benchRthRetBps
  if (
    !isEtf &&
    relGapBps !== null &&
    benchRthRetBps !== null &&
    side * relGapBps >= config.minLargeGapBps &&
    (side * relGapBps) / volBps >= config.minLargeGapAtrMultiple &&
    side * relRthRetBps <= -config.maxRelativeGapRejectionAtrMultiple * volBps
  ) {
    return {
      admitted: false,
      rejectionReason: `Xenon target ${symbol} rejected its benchmark-adjusted overnight gap during regular trading`,
    }
  }
  const netRthBps = side * rthRetBps - 2 * spreadBps
  const rthProgressZ = netRthBps / volBps
  if (
    !Number.isFinite(netRthBps) ||
    netRthBps < config.minRthNetProgressBps ||
    !Number.isFinite(rthProgressZ) ||
    rthProgressZ < config.minVolNormRthProgress
  ) {
    return {
      admitted: false,
      rejectionReason: `Xenon target ${symbol} lacks confirmed regular-session progress from open`,
    }
  }
  if (!isEtf && benchRthRetBps !== null && side * relRthRetBps < 0) {
    return {
      admitted: false,
      rejectionReason: `Xenon target ${symbol} lags benchmark regular-session repricing`,
    }
  }
  const open30ProgressZ = (side * open30RetBps) / volBps
  const openConfirmFactor = open30ProgressZ >= 0 ? 1.0 : Math.max(0.5, 1.0 + 0.5 * open30ProgressZ)
  const participationFactor = clip(
    0.5 + 0.5 * (Math.log1p(rvolSession) / Math.log1p(config.participationRefRatio)),
    0.5,
    1.25,
  )
  const gapFollowFactor =
    gapBps !== null &&
    side * gapBps >= config.minLargeGapBps &&
    (side * gapBps) / volBps >= config.minLargeGapAtrMultiple &&
    side * open30RetBps < 0
      ? 0.75
      : 1.0
  const relRthProgressZ = isEtf || benchRthRetBps === null ? 0 : (side * relRthRetBps) / volBps
  return {
    admitted: true,
    rthRetBps,
    open30RetBps,
    gapBps,
    rvolSession,
    rthProgressZ,
    relRthProgressZ,
    open30ProgressZ,
    openConfirmFactor,
    participationFactor,
    gapFollowFactor,
  }
}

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

export const observedP2ContinuationRejection = (input: {
  readonly symbol: string
  readonly side: XenonOrderSide
  readonly startClose: number | undefined
  readonly endClose: number | undefined
  readonly quote: XenonObservedQuote | null | undefined
  readonly windowStats: XenonObservedBarWindowStats | null | undefined
  readonly atrBps: number | undefined
  readonly sessionPath: XenonObservedSessionPath | null | undefined
  readonly dvolUsd: number | undefined
  readonly isEtf: boolean
  readonly benchGapBps: number | null
  readonly benchRthRetBps: number | null
}): string | undefined => {
  const {
    symbol,
    side,
    startClose,
    endClose,
    quote,
    windowStats,
    atrBps,
    sessionPath,
    dvolUsd,
    isEtf,
    benchGapBps,
    benchRthRetBps,
  } = input
  if (startClose === undefined || endClose === undefined) {
    return `Xenon target ${symbol} lacks completed rolling evidence`
  }
  if (!Number.isFinite(startClose) || startClose <= 0 || !Number.isFinite(endClose) || endClose <= 0) {
    return `Xenon target ${symbol} has invalid or duplicate rolling evidence`
  }
  const retBps = relativeBps(endClose, startClose)
  if (!Number.isFinite(retBps)) {
    return `Xenon target ${symbol} has invalid or duplicate rolling evidence`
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
  const netRetBps = sideSign * retBps - 2 * quote.spreadBps
  if (!Number.isFinite(netRetBps) || netRetBps < config.minNetSignalBps) {
    return `Xenon target ${symbol} no longer confirms the ${config.minNetSignalBps}bp net rolling signal during grace`
  }
  const volNormNetSignal = netRetBps / Math.max(atrBps, 50)
  if (!Number.isFinite(volNormNetSignal) || volNormNetSignal < config.minVolNormNetSignal) {
    return `Xenon target ${symbol} net signal falls below volatility floor during grace`
  }
  if (!isValidObservedWindowStats(windowStats)) {
    return `Xenon target ${symbol} lacks valid rolling window evidence during grace`
  }
  const reversalLimit = Math.max(config.maxRecentReversalAbsBps, config.maxRecentReversalFraction * Math.abs(retBps))
  if (windowStats.retRecentBps !== null && sideSign * windowStats.retRecentBps < -reversalLimit) {
    return `Xenon target ${symbol} exhibits adverse recent reversal during grace`
  }
  if (
    windowStats.windowVwap !== null &&
    sideSign * relativeBps(endClose, windowStats.windowVwap) < -config.maxAdverseVwapOffsetBps
  ) {
    return `Xenon target ${symbol} broke below adverse VWAP offset during grace`
  }
  const repricing = evaluateObservedRepricingEvidence({
    symbol,
    side: sideSign,
    px: endClose,
    spreadBps: quote.spreadBps,
    atrBps,
    dvolUsd,
    isEtf,
    sessionPath,
    benchGapBps,
    benchRthRetBps,
  })
  if (!repricing.admitted) return repricing.rejectionReason
  return undefined
}

const compareBenchmarks = (a: ObservedOpportunity, b: ObservedOpportunity) =>
  a.spreadBps - b.spreadBps || b.dvolUsd - a.dvolUsd || b.windowDollarVolumeUsd - a.windowDollarVolumeUsd || a.si - b.si

type ObservedP2SelectionInput = {
  readonly policy: XenonIntradayCorePolicy
  readonly symbols: readonly XenonSymbolMeta[]
  readonly cm: readonly number[]
  readonly c150: readonly number[]
  readonly valM: readonly boolean[]
  readonly val150: readonly boolean[]
  readonly atr: readonly number[]
  readonly dvol: readonly number[]
  readonly observed: XenonObservedP2Input
  readonly eligibleCandidate?: (symbol: string, side: XenonOrderSide) => boolean
  readonly pinnedSymbols?: ReadonlySet<string>
}

const scanObservedP2Universe = (input: ObservedP2SelectionInput) => {
  const { policy, symbols, cm, c150, valM, val150, atr, dvol, observed, eligibleCandidate, pinnedSymbols } = input
  const nSym = symbols.length
  if (
    !Number.isFinite(policy.minOrderNotionalUsd) ||
    policy.minOrderNotionalUsd <= 0 ||
    cm.length !== nSym ||
    c150.length !== nSym ||
    valM.length !== nSym ||
    val150.length !== nSym ||
    atr.length !== nSym ||
    dvol.length !== nSym ||
    observed.quotes.length !== nSym ||
    observed.windowStats.length !== nSym ||
    observed.sessionPaths.length !== nSym
  ) {
    return null
  }

  const config = OBSERVED_P2_RANKING_CONFIG
  const approved = new Set(policy.candidateSymbols)
  const seen = new Set<string>()
  const validReturns: number[] = []
  const validRthReturns: number[] = []
  const validGaps: number[] = []
  const benchmarks: (ObservedOpportunity & { readonly needsBorrow: boolean })[] = []
  const opportunities: ObservedOpportunity[] = []
  const corePool: XenonObservedRankedCandidate[] = []
  const etfPool: XenonObservedRankedCandidate[] = []

  for (const [si, meta] of symbols.entries()) {
    if (meta.candidateSymbol === false || !approved.has(meta.symbol)) continue
    if (seen.has(meta.symbol)) return null
    seen.add(meta.symbol)
    const px = cm[si]
    if (valM[si] !== true || px === undefined || !Number.isFinite(px) || px <= 0) continue

    const leg = { si, sym: meta.symbol, cluster: meta.cluster, px }
    const pinned = pinnedSymbols?.has(meta.symbol) === true
    if (pinned) {
      const pool = meta.cluster === 'BROAD_INDEX' ? etfPool : corePool
      pool.push({ ...leg, pinned: true })
    }

    const prevPx = c150[si]
    if (val150[si] !== true || prevPx === undefined || !Number.isFinite(prevPx) || prevPx <= 0) continue
    const stats = observed.windowStats[si]
    if (!isValidObservedWindowStats(stats)) continue
    const retBps = relativeBps(px, prevPx)
    if (!Number.isFinite(retBps)) continue

    const sessionPath = observed.sessionPaths[si] ?? null
    const validPath = isValidObservedSessionPath(sessionPath)
    if (validPath && sessionPath.settlementStatus === 'UNVERIFIED_SPLIT') continue

    const quote = observed.quotes[si]
    if (quote !== null && !isValidPositiveQuote(quote)) continue
    const driftBps = quote === null ? null : relativeBps(quote.midPrice, px)
    if (driftBps !== null && (!Number.isFinite(driftBps) || Math.abs(driftBps) > config.maxQuoteToBarDriftBps)) continue

    const rthRetBps = validPath ? relativeBps(px, sessionPath.sessionOpen) : null
    const gapBps =
      validPath && sessionPath.settlementStatus === 'VALID' && sessionPath.prevClose !== null
        ? relativeBps(sessionPath.sessionOpen, sessionPath.prevClose)
        : null

    // Breadth is market evidence. Losing borrow or entering cooldown must not move the median.
    validReturns.push(retBps)
    if (rthRetBps !== null && Number.isFinite(rthRetBps)) validRthReturns.push(rthRetBps)
    if (gapBps !== null && Number.isFinite(gapBps)) validGaps.push(gapBps)
    if (quote === null || driftBps === null) continue
    // Cross-multiply before subtracting nearly equal prices: 23.97 / 24.03 is exactly 25bp.
    if (
      quote.askPrice * (20_000 - config.maxObservedSpreadBps) >
      quote.bidPrice * (20_000 + config.maxObservedSpreadBps)
    )
      continue
    const atrBps = atr[si]
    if (atrBps === undefined || !Number.isFinite(atrBps) || atrBps <= 0) continue

    const direction = Math.sign(retBps)
    if (direction * driftBps < -config.maxAdverseQuoteDriftBps) continue
    const reversalLimit = Math.max(config.maxRecentReversalAbsBps, config.maxRecentReversalFraction * Math.abs(retBps))
    if (stats.retRecentBps !== null && direction * stats.retRecentBps < -reversalLimit) continue
    if (stats.windowVwap !== null && direction * relativeBps(px, stats.windowVwap) < -config.maxAdverseVwapOffsetBps)
      continue
    // A flat ETF can veto the basket. Prefer its LONG side when usable; otherwise its
    // evidence depends on confirming SHORT eligibility just like a falling benchmark.
    const eligible = (side: XenonOrderSide) =>
      pinned || eligibleCandidate === undefined || eligibleCandidate(meta.symbol, side) === true
    const long = direction >= 0 && quote.askNotionalUsd >= config.minObservedSideTobUsd && eligible('LONG')
    const short = !long && direction <= 0 && quote.bidNotionalUsd >= config.minObservedSideTobUsd && eligible('SHORT')
    if (!long && !short) continue
    const dv = dvol[si]
    const opportunity: ObservedOpportunity = {
      ...leg,
      retBps,
      rthRetBps: rthRetBps !== null && Number.isFinite(rthRetBps) ? rthRetBps : null,
      gapBps: gapBps !== null && Number.isFinite(gapBps) ? gapBps : null,
      sessionPath: validPath ? sessionPath : null,
      atrBps,
      dvolUsd: dv !== undefined && Number.isFinite(dv) && dv > 0 ? dv : 0,
      windowDollarVolumeUsd: stats.windowDollarVolumeUsd,
      pathEfficiency: stats.pathEfficiency,
      spreadBps: quote.spreadBps,
      sideTobUsd: long ? quote.askNotionalUsd : quote.bidNotionalUsd,
    }
    // A filled ETF retains its measured benchmark return, not a second entry or a new borrow requirement.
    if (meta.cluster === 'BROAD_INDEX') benchmarks.push({ ...opportunity, needsBorrow: short && !pinned })
    if (!pinned) opportunities.push(opportunity)
  }

  if (validReturns.length < config.minValidUniverseSymbols) return null
  if (validRthReturns.length < config.minValidUniverseSymbols) return null
  const universeMedianRetBps = medianFinite(validReturns)
  const universeMedianRthRetBps = medianFinite(validRthReturns)
  if (!Number.isFinite(universeMedianRetBps) || !Number.isFinite(universeMedianRthRetBps)) {
    return null
  }
  const universeMedianGapBps =
    validGaps.length >= config.minValidUniverseSymbols ? medianFinite(validGaps) : null
  const benchmark = benchmarks.sort(compareBenchmarks)[0]
  const rqBps = benchmark?.retBps ?? universeMedianRetBps
  const rqBenchmarkAtr10Bps = benchmark?.atrBps ?? null
  const benchRthRetBps = benchmark?.rthRetBps ?? universeMedianRthRetBps
  const benchGapBps =
    benchmark?.gapBps ?? (universeMedianGapBps !== null && Number.isFinite(universeMedianGapBps) ? universeMedianGapBps : null)
  return {
    benchmarks,
    opportunities,
    corePool,
    etfPool,
    universeMedianRetBps,
    universeMedianRthRetBps,
    benchmark,
    rqBps,
    rqBenchmarkAtr10Bps,
    benchRthRetBps,
    benchGapBps,
  }
}

export const resolveObservedP2BenchmarkContext = (
  input: ObservedP2SelectionInput,
): { readonly benchGapBps: number | null; readonly benchRthRetBps: number | null } => {
  const scan = scanObservedP2Universe(input)
  if (scan === null) return { benchGapBps: null, benchRthRetBps: null }
  return { benchGapBps: scan.benchGapBps, benchRthRetBps: scan.benchRthRetBps }
}

export const selectObservedP2Candidates = (input: ObservedP2SelectionInput): XenonObservedP2Selection => {
  const { policy, pinnedSymbols } = input
  const scan = scanObservedP2Universe(input)
  if (scan === null) return emptySelection(null, null)
  const {
    benchmarks,
    opportunities,
    corePool,
    etfPool,
    universeMedianRetBps,
    universeMedianRthRetBps,
    benchmark,
    rqBps,
    rqBenchmarkAtr10Bps,
    benchRthRetBps,
    benchGapBps,
  } = scan
  const config = OBSERVED_P2_RANKING_CONFIG
  const benchVolBps = Math.max(benchmark?.atrBps ?? 150, 50)
  const minBenchBps = Math.max(policy.p2MidMinReturnBps, config.minBenchmarkReturnBps)
  const side = rqBps > 0 ? 1 : -1
  // Resolve the provisional benchmark and possible substitutes before trusting a veto or fallback.
  const shortEligibilitySymbols: string[] = []
  if (benchmark?.needsBorrow === true) {
    for (const row of benchmarks) {
      if (pinnedSymbols?.has(row.sym) === true) break
      if (row.needsBorrow) shortEligibilitySymbols.push(row.sym)
    }
  }
  const marketGapRejected = isRejectedLargeGap(benchGapBps, side, benchVolBps, benchRthRetBps)
  const marketRthConfirmed = universeMedianRthRetBps * side >= 0
  const admitted =
    Math.abs(rqBps) >= minBenchBps && universeMedianRetBps * side >= 0 && !marketGapRejected && marketRthConfirmed
  const possibleShortFallback =
    !marketGapRejected &&
    marketRthConfirmed &&
    shortEligibilitySymbols.length > 0 &&
    universeMedianRetBps <= 0 &&
    (universeMedianRetBps <= -minBenchBps || benchmarks.some((row) => row.retBps <= -minBenchBps))
  if (!admitted && !possibleShortFallback) {
    return emptySelection(rqBps, rqBenchmarkAtr10Bps, shortEligibilitySymbols)
  }

  const pinnedClusters = new Set(corePool.map((leg) => leg.cluster))
  const logDenom = Math.log1p(config.liqRefMultiple)
  for (const {
    si,
    sym,
    cluster,
    px,
    retBps,
    atrBps,
    dvolUsd,
    sessionPath,
    pathEfficiency,
    spreadBps,
    sideTobUsd,
  } of opportunities) {
    const netRet30Bps = side * retBps - 2 * spreadBps
    if (netRet30Bps < config.minNetSignalBps) continue
    const volBps = Math.max(atrBps, 50)
    const volNormNetSignal = netRet30Bps / volBps
    if (volNormNetSignal < config.minVolNormNetSignal) continue

    const etf = cluster === 'BROAD_INDEX'
    const relativeStrength = etf ? 0 : side * (retBps - universeMedianRetBps)
    if (relativeStrength < 0) continue

    const repricing = evaluateObservedRepricingEvidence({
      symbol: sym,
      side,
      px,
      spreadBps,
      atrBps,
      dvolUsd,
      isEtf: etf,
      sessionPath,
      benchGapBps,
      benchRthRetBps,
    })
    if (!repricing.admitted) continue

    const effFactor = 0.5 + 0.5 * clip(pathEfficiency, 0, 1)
    const liqFactor = clip(Math.log1p(sideTobUsd / policy.minOrderNotionalUsd) / logDenom, 0.35, 1.0)
    const score =
      (0.5 * volNormNetSignal + 0.5 * repricing.rthProgressZ + 0.5 * repricing.relRthProgressZ) *
      repricing.openConfirmFactor *
      repricing.participationFactor *
      repricing.gapFollowFactor *
      effFactor *
      liqFactor
    if (!Number.isFinite(score) || score <= 0) continue

    if (side < 0 && !etf && !pinnedClusters.has(cluster)) shortEligibilitySymbols.push(sym)
    const pool = etf ? etfPool : corePool
    pool.push({ si, sym, cluster, px, score, netRet30Bps, spreadBps, sideTobUsd, pinned: false })
  }

  if (!admitted) return emptySelection(rqBps, rqBenchmarkAtr10Bps, shortEligibilitySymbols)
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
  for (const leg of [...coreLegs, ...etfLegs]) {
    if (!leg.pinned) netSignalBpsBySymbol.set(leg.sym, side * leg.netRet30Bps)
  }

  return { rqBps, rqBenchmarkAtr10Bps, side, coreLegs, etfLegs, shortEligibilitySymbols, netSignalBpsBySymbol }
}
