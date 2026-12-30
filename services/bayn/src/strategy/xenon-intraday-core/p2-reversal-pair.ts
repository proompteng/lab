import {
  OBSERVED_P2_RANKING_CONFIG,
  isValidPositiveQuote,
  type XenonObservedBarWindowStats,
  type XenonObservedP2Input,
  type XenonObservedQuote,
} from './observed-ranking'
import { defaultXenonIntradayCorePolicy, rollingXenonSchedule, type XenonIntradayCorePolicy } from './policy'
import type { XenonCluster, XenonOrderSide, XenonPlannedEnterOrder, XenonSymbolMeta } from './signals'

export type XenonP2Mode = 'continuation' | 'reversal_pair'

/**
 * Frozen precommitted specification for the P2 cross-sectional reversal pair challenger.
 * Zero tuned parameters: every numeric threshold is anchored to shipped P2 constants.
 */
export const P2_REVERSAL_PAIR_SPEC = Object.freeze({
  schemaVersion: 'bayn.p2-reversal-pair.v1' as const,
  sign: -1 as const,
  lookbackMinutes: rollingXenonSchedule.lookbackMinutes,
  holdMinutes: defaultXenonIntradayCorePolicy.p2MidHoldMinutes,
  stopBps: defaultXenonIntradayCorePolicy.p2StopBps,
  minValidUniverseSymbols: OBSERVED_P2_RANKING_CONFIG.minValidUniverseSymbols,
  maxObservedSpreadBps: OBSERVED_P2_RANKING_CONFIG.maxObservedSpreadBps,
  minObservedSideTobUsd: OBSERVED_P2_RANKING_CONFIG.minObservedSideTobUsd,
  maxQuoteToBarDriftBps: OBSERVED_P2_RANKING_CONFIG.maxQuoteToBarDriftBps,
  maxAdverseQuoteDriftBps: OBSERVED_P2_RANKING_CONFIG.maxAdverseQuoteDriftBps,
  minNetSignalBps: OBSERVED_P2_RANKING_CONFIG.minNetSignalBps,
  minVolNormNetSignal: OBSERVED_P2_RANKING_CONFIG.minVolNormNetSignal,
  volFloorBps: 50 as const,
} as const)

export interface P2ReversalPairCandidate {
  readonly si: number
  readonly sym: string
  readonly cluster: XenonCluster
  readonly px: number
  readonly side: XenonOrderSide
  readonly pinned: boolean
  readonly score: number
  readonly rawRelRetBps: number
  readonly netSignalBps: number
  readonly spreadBps: number
  readonly sideTobUsd: number
}

export interface P2ReversalPairSelection {
  readonly universeMedianRetBps: number | null
  readonly longLeg: P2ReversalPairCandidate | null
  readonly shortLeg: P2ReversalPairCandidate | null
  readonly shortEligibilitySymbols: readonly string[]
  readonly netSignalBpsBySymbol: ReadonlyMap<string, number>
}

export interface P2PairLegCandidate {
  readonly symbol: string
  readonly side: XenonOrderSide
  readonly tag: 'P2_MID_SEMI' | 'P2_MID_MEGA'
  readonly plannedNotionalMicros: bigint
  readonly entryPriceMicros: bigint
  readonly touchPriceMicros: bigint
  readonly maxExecutableShares: bigint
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

const relativeBps = (price: number, reference: number) => (price * 10_000) / reference - 10_000

const isValidWindowStats = (stats: XenonObservedBarWindowStats | null | undefined): boolean => {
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

const exceedsMaxSpreadBps = (quote: XenonObservedQuote, maxSpreadBps: number): boolean =>
  quote.askPrice * (20_000 - maxSpreadBps) > quote.bidPrice * (20_000 + maxSpreadBps)

const emptySelection = (
  universeMedianRetBps: number | null,
  shortEligibilitySymbols: readonly string[] = [],
): P2ReversalPairSelection => ({
  universeMedianRetBps,
  longLeg: null,
  shortLeg: null,
  shortEligibilitySymbols,
  netSignalBpsBySymbol: new Map(),
})

const compareByRank = (a: P2ReversalPairCandidate, b: P2ReversalPairCandidate): number => {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
  if (b.score !== a.score) return b.score - a.score
  if (b.netSignalBps !== a.netSignalBps) return b.netSignalBps - a.netSignalBps
  if (a.spreadBps !== b.spreadBps) return a.spreadBps - b.spreadBps
  if (b.sideTobUsd !== a.sideTobUsd) return b.sideTobUsd - a.sideTobUsd
  return a.si - b.si
}

export const selectObservedP2ReversalPair = (input: {
  readonly policy: XenonIntradayCorePolicy
  readonly symbols: readonly XenonSymbolMeta[]
  readonly cm: readonly number[]
  readonly c150: readonly number[]
  readonly valM: readonly boolean[]
  readonly val150: readonly boolean[]
  readonly atr: readonly number[]
  readonly observed: XenonObservedP2Input
  readonly eligibleCandidate?: (symbol: string, side: XenonOrderSide) => boolean
  readonly pinnedSymbols?: ReadonlySet<string>
  readonly pinnedSides?: ReadonlyMap<string, XenonOrderSide>
}): P2ReversalPairSelection => {
  const { policy, symbols, cm, c150, valM, val150, atr, observed, eligibleCandidate, pinnedSymbols, pinnedSides } =
    input
  const nSym = symbols.length
  if (
    !Number.isFinite(policy.minOrderNotionalUsd) ||
    policy.minOrderNotionalUsd <= 0 ||
    cm.length !== nSym ||
    c150.length !== nSym ||
    valM.length !== nSym ||
    val150.length !== nSym ||
    atr.length !== nSym ||
    observed.quotes.length !== nSym ||
    observed.windowStats.length !== nSym
  ) {
    return emptySelection(null)
  }

  const spec = P2_REVERSAL_PAIR_SPEC
  const approved = new Set(policy.candidateSymbols)
  const seen = new Set<string>()
  const validReturns: number[] = []
  const rows: {
    readonly si: number
    readonly sym: string
    readonly cluster: XenonCluster
    readonly px: number
    readonly retBps: number
    readonly atrBps: number
    readonly quote: XenonObservedQuote
    readonly driftBps: number
  }[] = []
  const longPool: P2ReversalPairCandidate[] = []
  const shortPool: P2ReversalPairCandidate[] = []

  for (const [si, meta] of symbols.entries()) {
    if (meta.candidateSymbol === false || !approved.has(meta.symbol) || meta.cluster === 'BROAD_INDEX') continue
    if (seen.has(meta.symbol)) return emptySelection(null)
    seen.add(meta.symbol)
    const px = cm[si]
    if (valM[si] !== true || px === undefined || !Number.isFinite(px) || px <= 0) continue

    const isPinned = pinnedSymbols?.has(meta.symbol) === true
    if (isPinned) {
      const pinnedSide = pinnedSides?.get(meta.symbol)
      if (pinnedSide === 'LONG' || pinnedSide === 'SHORT') {
        const pool = pinnedSide === 'LONG' ? longPool : shortPool
        pool.push({
          si,
          sym: meta.symbol,
          cluster: meta.cluster,
          px,
          side: pinnedSide,
          pinned: true,
          score: Number.POSITIVE_INFINITY,
          rawRelRetBps: 0,
          netSignalBps: 0,
          spreadBps: 0,
          sideTobUsd: 0,
        })
      }
    }

    const prevPx = c150[si]
    if (val150[si] !== true || prevPx === undefined || !Number.isFinite(prevPx) || prevPx <= 0) continue
    const stats = observed.windowStats[si]
    if (!isValidWindowStats(stats)) continue
    const retBps = relativeBps(px, prevPx)
    if (!Number.isFinite(retBps)) continue

    const quote = observed.quotes[si]
    if (quote !== null && !isValidPositiveQuote(quote)) continue
    const driftBps = quote === null ? null : relativeBps(quote.midPrice, px)
    if (driftBps !== null && (!Number.isFinite(driftBps) || Math.abs(driftBps) > spec.maxQuoteToBarDriftBps)) continue

    // Cross-sectional median is market evidence; borrow/cooldown must not shift the median.
    validReturns.push(retBps)
    if (isPinned || quote === null || driftBps === null) continue
    if (exceedsMaxSpreadBps(quote, spec.maxObservedSpreadBps)) continue
    const atrBps = atr[si]
    if (atrBps === undefined || !Number.isFinite(atrBps) || atrBps <= 0) continue
    rows.push({ si, sym: meta.symbol, cluster: meta.cluster, px, retBps, atrBps, quote, driftBps })
  }

  if (validReturns.length < spec.minValidUniverseSymbols) return emptySelection(null)
  const universeMedianRetBps = medianFinite(validReturns)
  if (!Number.isFinite(universeMedianRetBps)) return emptySelection(null)

  const shortEligibilitySymbols: string[] = []
  for (const row of rows) {
    const rawRelRetBps = row.retBps - universeMedianRetBps
    const volBps = Math.max(row.atrBps, spec.volFloorBps)

    // Reversal sign = -1: fade relative loser LONG (rawRelRetBps < 0)
    const longNetBps = spec.sign * rawRelRetBps - 2 * row.quote.spreadBps
    const longVolNorm = longNetBps / volBps
    if (
      longNetBps >= spec.minNetSignalBps &&
      longVolNorm >= spec.minVolNormNetSignal &&
      row.driftBps >= -spec.maxAdverseQuoteDriftBps &&
      row.quote.askNotionalUsd >= spec.minObservedSideTobUsd &&
      (eligibleCandidate === undefined || eligibleCandidate(row.sym, 'LONG'))
    ) {
      longPool.push({
        si: row.si,
        sym: row.sym,
        cluster: row.cluster,
        px: row.px,
        side: 'LONG',
        pinned: false,
        score: longVolNorm,
        rawRelRetBps,
        netSignalBps: longNetBps,
        spreadBps: row.quote.spreadBps,
        sideTobUsd: row.quote.askNotionalUsd,
      })
    }

    // Reversal sign = -1: fade relative winner SHORT (rawRelRetBps > 0)
    const shortNetBps = -spec.sign * rawRelRetBps - 2 * row.quote.spreadBps
    const shortVolNorm = shortNetBps / volBps
    if (
      shortNetBps >= spec.minNetSignalBps &&
      shortVolNorm >= spec.minVolNormNetSignal &&
      -row.driftBps >= -spec.maxAdverseQuoteDriftBps &&
      row.quote.bidNotionalUsd >= spec.minObservedSideTobUsd
    ) {
      shortEligibilitySymbols.push(row.sym)
      if (eligibleCandidate === undefined || eligibleCandidate(row.sym, 'SHORT')) {
        shortPool.push({
          si: row.si,
          sym: row.sym,
          cluster: row.cluster,
          px: row.px,
          side: 'SHORT',
          pinned: false,
          score: shortVolNorm,
          rawRelRetBps,
          netSignalBps: shortNetBps,
          spreadBps: row.quote.spreadBps,
          sideTobUsd: row.quote.bidNotionalUsd,
        })
      }
    }
  }

  const rankedLongs = longPool.sort(compareByRank)
  const rankedShorts = shortPool.sort(compareByRank)
  let bestLong: P2ReversalPairCandidate | null = null
  let bestShort: P2ReversalPairCandidate | null = null
  for (const candL of rankedLongs) {
    const matchS = rankedShorts.find((candS) => candS.sym !== candL.sym)
    if (matchS !== undefined) {
      bestLong = candL
      bestShort = matchS
      break
    }
  }
  if (bestLong === null || bestShort === null) {
    return emptySelection(universeMedianRetBps, shortEligibilitySymbols)
  }

  const netSignalBpsBySymbol = new Map<string, number>()
  if (!bestLong.pinned) netSignalBpsBySymbol.set(bestLong.sym, bestLong.netSignalBps)
  if (!bestShort.pinned) netSignalBpsBySymbol.set(bestShort.sym, -bestShort.netSignalBps)

  return {
    universeMedianRetBps,
    longLeg: bestLong,
    shortLeg: bestShort,
    shortEligibilitySymbols,
    netSignalBpsBySymbol,
  }
}

export const observedP2ReversalGraceRejection = (input: {
  readonly symbol: string
  readonly side: XenonOrderSide
  readonly startClose: number | undefined
  readonly endClose: number | undefined
  readonly universeMedianRetBps: number | null | undefined
  readonly quote: XenonObservedQuote | null | undefined
  readonly windowStats: XenonObservedBarWindowStats | null | undefined
  readonly atrBps: number | undefined
}): string | undefined => {
  const { symbol, side, startClose, endClose, universeMedianRetBps, quote, windowStats, atrBps } = input
  if (startClose === undefined || endClose === undefined) {
    return `Xenon reversal target ${symbol} lacks completed rolling evidence`
  }
  if (!Number.isFinite(startClose) || startClose <= 0 || !Number.isFinite(endClose) || endClose <= 0) {
    return `Xenon reversal target ${symbol} has invalid or duplicate rolling evidence`
  }
  if (universeMedianRetBps === null || universeMedianRetBps === undefined || !Number.isFinite(universeMedianRetBps)) {
    return `Xenon reversal target ${symbol} lacks cross-sectional median evidence during grace`
  }
  const retBps = relativeBps(endClose, startClose)
  if (!Number.isFinite(retBps)) {
    return `Xenon reversal target ${symbol} has invalid or duplicate rolling evidence`
  }
  const spec = P2_REVERSAL_PAIR_SPEC
  if (!isValidPositiveQuote(quote)) {
    return `Xenon reversal target ${symbol} lacks a valid observed quote during grace`
  }
  if (exceedsMaxSpreadBps(quote, spec.maxObservedSpreadBps)) {
    return `Xenon reversal target ${symbol} exceeds the ${spec.maxObservedSpreadBps}bp observed spread limit during grace`
  }
  const sideSign = side === 'SHORT' ? -1 : 1
  const sideTobUsd = sideSign > 0 ? quote.askNotionalUsd : quote.bidNotionalUsd
  if (sideTobUsd < spec.minObservedSideTobUsd) {
    return `Xenon reversal target ${symbol} lacks required execution-side liquidity during grace`
  }
  const driftBps = relativeBps(quote.midPrice, endClose)
  if (!Number.isFinite(driftBps) || Math.abs(driftBps) > spec.maxQuoteToBarDriftBps) {
    return `Xenon reversal target ${symbol} quote-to-bar drift exceeds ${spec.maxQuoteToBarDriftBps}bp during grace`
  }
  if (sideSign * driftBps < -spec.maxAdverseQuoteDriftBps) {
    return `Xenon reversal target ${symbol} adverse quote drift exceeds ${spec.maxAdverseQuoteDriftBps}bp during grace`
  }
  if (atrBps === undefined || !Number.isFinite(atrBps) || atrBps <= 0) {
    return `Xenon reversal target ${symbol} lacks valid volatility evidence during grace`
  }
  // Reversal sign = -1: LONG wants (ret - med) < 0, SHORT wants (ret - med) > 0
  const netSignalBps = sideSign * spec.sign * (retBps - universeMedianRetBps) - 2 * quote.spreadBps
  if (!Number.isFinite(netSignalBps) || netSignalBps < spec.minNetSignalBps) {
    return `Xenon reversal target ${symbol} no longer confirms the ${spec.minNetSignalBps}bp net reversal signal during grace`
  }
  const volNorm = netSignalBps / Math.max(atrBps, spec.volFloorBps)
  if (!Number.isFinite(volNorm) || volNorm < spec.minVolNormNetSignal) {
    return `Xenon reversal target ${symbol} net reversal falls below volatility floor during grace`
  }
  if (!isValidWindowStats(windowStats)) {
    return `Xenon reversal target ${symbol} lacks valid rolling window evidence during grace`
  }
  return undefined
}

export const isP2ReversalPairOrder = (order: { readonly tag: string }): boolean =>
  order.tag === 'P2_MID_SEMI' || order.tag === 'P2_MID_MEGA'

export const isPairedP2EnterOrders = (orders: readonly Pick<XenonPlannedEnterOrder, 'tag' | 'side'>[]): boolean =>
  orders.length >= 2 &&
  orders.every(isP2ReversalPairOrder) &&
  orders.some((order) => order.side === 'LONG') &&
  orders.some((order) => order.side === 'SHORT')

const minBigInt = (a: bigint, b: bigint): bigint => (a < b ? a : b)

export const chooseMatchedPairWholeShares = (input: {
  readonly targetNotionalMicros: bigint
  readonly touchPriceMicros: bigint
  readonly maxExecutableShares: bigint
  readonly plannedNotionalMicros: bigint
  readonly minOrderNotionalMicros: bigint
}): bigint => {
  const { targetNotionalMicros, touchPriceMicros, maxExecutableShares, plannedNotionalMicros, minOrderNotionalMicros } =
    input
  const cappedTarget = minBigInt(targetNotionalMicros, plannedNotionalMicros)
  if (cappedTarget < minOrderNotionalMicros || touchPriceMicros <= 0n || maxExecutableShares <= 0n) return 0n
  const floorShares = minBigInt(maxExecutableShares, cappedTarget / touchPriceMicros)
  let chosen = floorShares
  const ceilShares = floorShares + 1n
  if (floorShares > 0n && ceilShares <= maxExecutableShares) {
    const floorNotional = floorShares * touchPriceMicros
    const ceilNotional = ceilShares * touchPriceMicros
    if (ceilNotional <= plannedNotionalMicros && ceilNotional - cappedTarget < cappedTarget - floorNotional) {
      chosen = ceilShares
    }
  }
  if (chosen <= 0n || chosen * touchPriceMicros < minOrderNotionalMicros) return 0n
  return chosen
}

const legCapacityMicros = (leg: P2PairLegCandidate): bigint =>
  leg.maxExecutableShares > 0n && leg.touchPriceMicros > 0n
    ? minBigInt(leg.plannedNotionalMicros, leg.maxExecutableShares * leg.touchPriceMicros)
    : 0n

export const planP2ReversalPartnerShares = (input: {
  readonly heldLongExposureMicros: bigint
  readonly heldShortExposureMicros: bigint
  readonly unfilledLeg: P2PairLegCandidate
  readonly minOrderNotionalMicros: bigint
  readonly totalCapMicros?: bigint | undefined
}): ReadonlyMap<string, bigint> | null => {
  const { heldLongExposureMicros, heldShortExposureMicros, unfilledLeg, minOrderNotionalMicros, totalCapMicros } = input
  if (!isP2ReversalPairOrder(unfilledLeg)) return null
  const residualMicros =
    unfilledLeg.side === 'SHORT'
      ? heldLongExposureMicros - heldShortExposureMicros
      : heldShortExposureMicros - heldLongExposureMicros
  if (residualMicros <= 0n) return null
  const targetTotal = totalCapMicros !== undefined ? minBigInt(residualMicros, totalCapMicros) : residualMicros
  if (targetTotal < minOrderNotionalMicros) return null
  const shares = chooseMatchedPairWholeShares({
    targetNotionalMicros: targetTotal,
    touchPriceMicros: unfilledLeg.touchPriceMicros,
    maxExecutableShares: unfilledLeg.maxExecutableShares,
    plannedNotionalMicros: unfilledLeg.plannedNotionalMicros,
    minOrderNotionalMicros,
  })
  if (shares <= 0n) return null
  return new Map([[unfilledLeg.symbol, shares]])
}

export const planP2ReversalBalancedPairShares = (input: {
  readonly heldLongExposureMicros: bigint
  readonly heldShortExposureMicros: bigint
  readonly longLeg: P2PairLegCandidate
  readonly shortLeg: P2PairLegCandidate
  readonly minOrderNotionalMicros: bigint
  readonly sideTargetCapMicros?: bigint | undefined
}): ReadonlyMap<string, bigint> | null => {
  const {
    heldLongExposureMicros,
    heldShortExposureMicros,
    longLeg,
    shortLeg,
    minOrderNotionalMicros,
    sideTargetCapMicros,
  } = input
  if (
    longLeg.side !== 'LONG' ||
    shortLeg.side !== 'SHORT' ||
    longLeg.symbol === shortLeg.symbol ||
    !isP2ReversalPairOrder(longLeg) ||
    !isP2ReversalPairOrder(shortLeg)
  ) {
    return null
  }
  const totalLongCap = heldLongExposureMicros + legCapacityMicros(longLeg)
  const totalShortCap = heldShortExposureMicros + legCapacityMicros(shortLeg)
  const maxCommon = minBigInt(totalLongCap, totalShortCap)
  const common = sideTargetCapMicros !== undefined ? minBigInt(maxCommon, sideTargetCapMicros) : maxCommon
  const longNeeded = common - heldLongExposureMicros
  const shortNeeded = common - heldShortExposureMicros
  if (longNeeded < minOrderNotionalMicros || shortNeeded < minOrderNotionalMicros) return null
  if (longLeg.touchPriceMicros <= 0n || shortLeg.touchPriceMicros <= 0n) return null

  let sL = minBigInt(
    longLeg.maxExecutableShares,
    minBigInt(longNeeded, longLeg.plannedNotionalMicros) / longLeg.touchPriceMicros,
  )
  let sS = minBigInt(
    shortLeg.maxExecutableShares,
    minBigInt(shortNeeded, shortLeg.plannedNotionalMicros) / shortLeg.touchPriceMicros,
  )
  if (sL <= 0n || sS <= 0n) return null

  const nL = heldLongExposureMicros + sL * longLeg.touchPriceMicros
  const nS = heldShortExposureMicros + sS * shortLeg.touchPriceMicros
  if (nL > nS) {
    sL = chooseMatchedPairWholeShares({
      targetNotionalMicros: nS - heldLongExposureMicros,
      touchPriceMicros: longLeg.touchPriceMicros,
      maxExecutableShares: sL,
      plannedNotionalMicros: longLeg.plannedNotionalMicros,
      minOrderNotionalMicros,
    })
  } else if (nS > nL) {
    sS = chooseMatchedPairWholeShares({
      targetNotionalMicros: nL - heldShortExposureMicros,
      touchPriceMicros: shortLeg.touchPriceMicros,
      maxExecutableShares: sS,
      plannedNotionalMicros: shortLeg.plannedNotionalMicros,
      minOrderNotionalMicros,
    })
  }
  if (
    sL <= 0n ||
    sS <= 0n ||
    sL * longLeg.touchPriceMicros < minOrderNotionalMicros ||
    sS * shortLeg.touchPriceMicros < minOrderNotionalMicros
  ) {
    return null
  }
  return new Map([
    [longLeg.symbol, sL],
    [shortLeg.symbol, sS],
  ])
}
