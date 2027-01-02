import { Schema } from 'effect'

import { matchesObservedIexSource, type IexSource } from './signal-window'
import { parseUtcNanos } from './xenon-observed-market'
import { portfolioRiskClusterForSymbol, type PortfolioRiskCluster } from './portfolio-risk-allocator'

export const PeerContextSchema = Schema.Struct({
  coverage: Schema.Literals(['FULL', 'SPARSE', 'UNAVAILABLE']),
  marketAlignment: Schema.Literals(['ALIGNED', 'MIXED', 'OPPOSING', 'UNAVAILABLE']),
  groupLeadership: Schema.Literals(['LEADING', 'INLINE', 'LAGGING', 'UNAVAILABLE']),
  peerReversal: Schema.Literals(['CONFIRMING', 'FLAT', 'REVERSING', 'UNAVAILABLE']),
  crowdingRisk: Schema.Literals(['INDEPENDENT', 'SHARED_TREND', 'PASSENGER', 'UNAVAILABLE']),
})
export type XenonPeerContext = typeof PeerContextSchema.Type

export const UNAVAILABLE_PEER_CONTEXT: XenonPeerContext = Object.freeze({
  coverage: 'UNAVAILABLE',
  marketAlignment: 'UNAVAILABLE',
  groupLeadership: 'UNAVAILABLE',
  peerReversal: 'UNAVAILABLE',
  crowdingRisk: 'UNAVAILABLE',
})

export const PEER_CONTEXT_CONFIG = Object.freeze({
  minBroadPeers: 4,
  minGroupPeers: 2,
  recentTailMinutes: 5,
  minCorrelationSteps: 5,
  crowdedCorrelationAtLeast: 0.5,
})

/**
 * Dormant `bayn.jev.protocol.v62` cross-cluster peer correlation policy:
 * Same-cluster legs remain strictly capped at 1 leg per cluster, while distinct-cluster
 * legs (Semi / Megacap / ETF) use a higher correlation threshold so trending-session
 * market beta (0.50-0.79) does not collapse diversified P2 baskets to 1 leg.
 */
export const V62_PEER_CONTEXT_CONFIG = Object.freeze({
  ...PEER_CONTEXT_CONFIG,
  crossClusterCrowdedCorrelationAtLeast: 0.8,
})

const MINUTE_NANOS = 60_000_000_000n
const MS_TO_NANOS = 1_000_000n
const EPS = 1e-12
const VAR_EPS = 1e-18

export interface PeerContextBar extends IexSource {
  readonly provider: string
  readonly symbol: string
  readonly eventAt: string
  readonly close: number
  readonly final: boolean
  readonly ingestedAt: string
  readonly marketSession: string
}

export interface PeerContextIndexInput {
  readonly source: IexSource
  readonly sessionOpenAt: string
  readonly windowEndMs: number
  readonly observedAt: string
  readonly startMinute: number
  readonly endMinute: number
  readonly eligibleSymbols: readonly string[]
  readonly excludedSymbols?: ReadonlySet<string>
  readonly bars: readonly PeerContextBar[]
}

export interface PeerContextInput extends PeerContextIndexInput {
  readonly candidateSymbol: string
  readonly side: 'LONG' | 'SHORT'
}

interface IndexedEligiblePeer {
  readonly symbol: string
  readonly cluster: PortfolioRiskCluster
  readonly closes: ReadonlyMap<number, number>
  readonly fullLogRet: number | null
  readonly recentLogRet: number | null
}

/** Immutable single-cut index built once from verified eligible session bars. */
export interface PeerContextIndex {
  readonly startMinute: number
  readonly endMinute: number
  readonly recentStart: number
  readonly eligibleSet: ReadonlySet<string>
  readonly eligiblePeers: readonly IndexedEligiblePeer[]
  readonly closesBySymbol: ReadonlyMap<string, ReadonlyMap<number, number>>
  readonly corrupted: ReadonlySet<string>
}

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 === 1 ? sorted[mid]! : 0.5 * (sorted[mid - 1]! + sorted[mid]!)
}

const pearsonCorrelation = (xs: readonly number[], ys: readonly number[], flatReference: 0 | null): number | null => {
  const n = xs.length
  if (n < PEER_CONTEXT_CONFIG.minCorrelationSteps || n !== ys.length) return null
  let sumX = 0
  let sumY = 0
  for (let i = 0; i < n; i++) {
    sumX += xs[i]!
    sumY += ys[i]!
  }
  const meanX = sumX / n
  const meanY = sumY / n
  let varX = 0
  let varY = 0
  let cov = 0
  for (let i = 0; i < n; i++) {
    const dx = xs[i]! - meanX
    const dy = ys[i]! - meanY
    varX += dx * dx
    varY += dy * dy
    cov += dx * dy
  }
  if (varX <= VAR_EPS) return null
  if (varY <= VAR_EPS) return flatReference
  return cov / Math.sqrt(varX * varY)
}

export const matchedPeerCorrelation = (
  index: PeerContextIndex,
  left: string,
  right: string,
  throughMinute: number,
): number | null => {
  const eligibleCloses = (symbol: string) => {
    if (!index.eligibleSet.has(symbol) || index.corrupted.has(symbol)) return undefined
    const bars = index.closesBySymbol.get(symbol)
    return bars?.has(index.startMinute) === true && bars.has(throughMinute) ? bars : undefined
  }
  const a = eligibleCloses(left)
  const b = eligibleCloses(right)
  if (a === undefined || b === undefined) return null

  const xs: number[] = []
  const ys: number[] = []
  let leftMoves = 0
  let rightMoves = 0
  for (let m = index.startMinute + 1; m <= throughMinute; m++) {
    const a0 = a.get(m - 1)
    const a1 = a.get(m)
    const b0 = b.get(m - 1)
    const b1 = b.get(m)
    if (a0 === undefined || a1 === undefined || b0 === undefined || b1 === undefined) continue
    xs.push(Math.log(a1 / a0))
    ys.push(Math.log(b1 / b0))
    if (a0 !== a1) leftMoves++
    if (b0 !== b1) rightMoves++
  }
  // A single shared print followed by unchanged closes can otherwise produce perfect correlation.
  if (Math.min(leftMoves, rightMoves) < PEER_CONTEXT_CONFIG.minCorrelationSteps) return null
  const correlation = pearsonCorrelation(xs, ys, null)
  return Number.isFinite(correlation) ? correlation : null
}

/**
 * Build a single causal verified bar index for one session cut so multiple candidates
 * share one timestamp-validated pass over `input.bars`.
 */
export const buildPeerContextIndex = (input: PeerContextIndexInput): PeerContextIndex | null => {
  const openNanos = parseUtcNanos(input.sessionOpenAt)
  const cutoff = parseUtcNanos(input.observedAt)
  if (
    openNanos === null ||
    !Number.isSafeInteger(input.windowEndMs) ||
    cutoff === null ||
    !Number.isInteger(input.startMinute) ||
    !Number.isInteger(input.endMinute) ||
    input.startMinute < 0 ||
    input.endMinute <= input.startMinute
  ) {
    return null
  }
  if (cutoff < BigInt(input.windowEndMs) * MS_TO_NANOS) return null
  if (openNanos + BigInt(input.endMinute + 1) * MINUTE_NANOS !== BigInt(input.windowEndMs) * MS_TO_NANOS) {
    return null
  }

  const eligibleSet = new Set<string>()
  const eligibleMeta: { readonly symbol: string; readonly cluster: PortfolioRiskCluster }[] = []
  for (const sym of input.eligibleSymbols) {
    if (eligibleSet.has(sym)) continue
    if (input.excludedSymbols?.has(sym) === true) continue
    const cluster = portfolioRiskClusterForSymbol(sym)
    if (cluster === undefined) continue
    eligibleSet.add(sym)
    eligibleMeta.push({ symbol: sym, cluster })
  }

  const closesBySymbol = new Map<string, Map<number, number>>()
  const corrupted = new Set<string>()
  // Dedup repeated eventAt strings within this single call only (GC'd on return).
  const eventMinuteByString = new Map<string, number | null>()

  for (const bar of input.bars) {
    if (
      !eligibleSet.has(bar.symbol) ||
      !bar.final ||
      bar.marketSession !== 'regular' ||
      !Number.isFinite(bar.close) ||
      bar.close <= 0
    )
      continue
    let minuteIndex = eventMinuteByString.get(bar.eventAt)
    if (minuteIndex === undefined) {
      const barNanos = parseUtcNanos(bar.eventAt)
      if (barNanos === null || barNanos < openNanos) {
        minuteIndex = null
      } else {
        const delta = barNanos - openNanos
        if (delta % MINUTE_NANOS !== 0n) {
          minuteIndex = null
        } else {
          const parsedMinute = Number(delta / MINUTE_NANOS)
          minuteIndex = parsedMinute >= input.startMinute && parsedMinute <= input.endMinute ? parsedMinute : null
        }
      }
      eventMinuteByString.set(bar.eventAt, minuteIndex)
    }
    if (minuteIndex === null || !matchesObservedIexSource(bar, input.source)) continue
    const received = parseUtcNanos(bar.ingestedAt)
    if (received === null || received > cutoff) continue

    let byMinute = closesBySymbol.get(bar.symbol)
    if (byMinute === undefined) {
      byMinute = new Map<number, number>()
      closesBySymbol.set(bar.symbol, byMinute)
    }
    if (byMinute.has(minuteIndex)) {
      corrupted.add(bar.symbol)
      continue
    }
    byMinute.set(minuteIndex, bar.close)
  }

  const recentStart = Math.max(input.startMinute, input.endMinute - PEER_CONTEXT_CONFIG.recentTailMinutes)
  const eligiblePeers: IndexedEligiblePeer[] = []
  for (const { symbol, cluster } of eligibleMeta) {
    if (corrupted.has(symbol)) continue
    const closes = closesBySymbol.get(symbol)
    if (closes === undefined) continue
    const pStart = closes.get(input.startMinute)
    const pEnd = closes.get(input.endMinute)
    const pRecent = closes.get(recentStart)
    eligiblePeers.push({
      symbol,
      cluster,
      closes,
      fullLogRet: pStart !== undefined && pEnd !== undefined ? Math.log(pEnd / pStart) : null,
      recentLogRet: pRecent !== undefined && pEnd !== undefined ? Math.log(pEnd / pRecent) : null,
    })
  }

  return {
    startMinute: input.startMinute,
    endMinute: input.endMinute,
    recentStart,
    eligibleSet,
    eligiblePeers,
    closesBySymbol,
    corrupted,
  }
}

/**
 * Derive compact, causal, direction-normalized cross-sectional peer context from
 * a prebuilt same-cut index, strictly excluding the candidate symbol from peer pools.
 */
export const peerContextFromIndex = (
  index: PeerContextIndex | null,
  candidateSymbol: string,
  side: 'LONG' | 'SHORT',
): XenonPeerContext => {
  if (index === null) return UNAVAILABLE_PEER_CONTEXT

  const candBars = index.closesBySymbol.get(candidateSymbol)
  const candStart = candBars?.get(index.startMinute)
  const candEnd = candBars?.get(index.endMinute)
  if (
    index.corrupted.has(candidateSymbol) ||
    candBars === undefined ||
    candStart === undefined ||
    candEnd === undefined
  ) {
    return UNAVAILABLE_PEER_CONTEXT
  }

  const candidateCluster = portfolioRiskClusterForSymbol(candidateSymbol)
  const dir = side === 'LONG' ? 1 : -1
  const candDirRet = dir * Math.log(candEnd / candStart)

  const broadPeers: { readonly symbol: string; readonly cluster: PortfolioRiskCluster; readonly dirRet: number }[] = []
  const groupPeers: { readonly symbol: string; readonly dirRet: number }[] = []
  const groupPeerMaps: ReadonlyMap<number, number>[] = []
  let spyDirRet: number | null = null

  const groupRecentDirRets: number[] = []
  let spyRecentDirRet: number | null = null

  for (const peer of index.eligiblePeers) {
    if (peer.symbol === candidateSymbol) continue
    const isSameGroup = candidateCluster !== undefined && peer.cluster === candidateCluster
    if (peer.fullLogRet !== null) {
      const dirRet = dir * peer.fullLogRet
      broadPeers.push({ symbol: peer.symbol, cluster: peer.cluster, dirRet })
      if (peer.symbol === 'SPY') spyDirRet = dirRet
      if (isSameGroup) {
        groupPeers.push({ symbol: peer.symbol, dirRet })
        groupPeerMaps.push(peer.closes)
      }
    }
    if (peer.recentLogRet !== null) {
      const recentDirRet = dir * peer.recentLogRet
      if (peer.symbol === 'SPY') spyRecentDirRet = recentDirRet
      if (isSameGroup) groupRecentDirRets.push(recentDirRet)
    }
  }

  if (broadPeers.length === 0) return UNAVAILABLE_PEER_CONTEXT

  const spyRequired = candidateSymbol !== 'SPY'
  const coverage: XenonPeerContext['coverage'] =
    broadPeers.length >= PEER_CONTEXT_CONFIG.minBroadPeers &&
    groupPeers.length >= PEER_CONTEXT_CONFIG.minGroupPeers &&
    (!spyRequired || (spyDirRet !== null && spyRecentDirRet !== null)) &&
    groupRecentDirRets.length >= PEER_CONTEXT_CONFIG.minGroupPeers
      ? 'FULL'
      : 'SPARSE'

  let marketAlignment: XenonPeerContext['marketAlignment'] = 'UNAVAILABLE'
  if (broadPeers.length >= PEER_CONTEXT_CONFIG.minBroadPeers) {
    let posCount = 0
    let negCount = 0
    for (const peer of broadPeers) {
      if (peer.dirRet > EPS) posCount += 1
      else if (peer.dirRet < -EPS) negCount += 1
    }
    const n = broadPeers.length
    if (posCount * 3 >= n * 2 && (spyDirRet === null || spyDirRet >= -EPS)) {
      marketAlignment = 'ALIGNED'
    } else if (negCount * 3 >= n * 2 && (spyDirRet === null || spyDirRet <= EPS)) {
      marketAlignment = 'OPPOSING'
    } else {
      marketAlignment = 'MIXED'
    }
  }

  let groupLeadership: XenonPeerContext['groupLeadership'] = 'UNAVAILABLE'
  if (groupPeers.length >= PEER_CONTEXT_CONFIG.minGroupPeers) {
    let beatCount = 0
    let loseCount = 0
    for (const peer of groupPeers) {
      if (candDirRet > peer.dirRet + EPS) beatCount += 1
      else if (candDirRet < peer.dirRet - EPS) loseCount += 1
    }
    const n = groupPeers.length
    const aboveSpy = spyDirRet === null || candDirRet > spyDirRet + EPS
    const belowSpy = spyDirRet !== null && candDirRet < spyDirRet - EPS
    if (candDirRet > EPS && beatCount * 4 >= n * 3 && aboveSpy) {
      groupLeadership = 'LEADING'
    } else if (loseCount * 4 >= n * 3 || (loseCount * 2 > n && belowSpy)) {
      groupLeadership = 'LAGGING'
    } else {
      groupLeadership = 'INLINE'
    }
  }

  let peerReversal: XenonPeerContext['peerReversal'] = 'UNAVAILABLE'
  if (index.endMinute > index.recentStart && groupRecentDirRets.length >= PEER_CONTEXT_CONFIG.minGroupPeers) {
    let revCount = 0
    let confCount = 0
    for (const ret of groupRecentDirRets) {
      if (ret < -EPS) revCount += 1
      else if (ret > EPS) confCount += 1
    }
    const n = groupRecentDirRets.length
    if (
      (revCount * 3 >= n * 2 && (spyRecentDirRet === null || spyRecentDirRet <= EPS)) ||
      (revCount * 2 > n && spyRecentDirRet !== null && spyRecentDirRet < -EPS)
    ) {
      peerReversal = 'REVERSING'
    } else if (
      (confCount * 3 >= n * 2 && (spyRecentDirRet === null || spyRecentDirRet >= -EPS)) ||
      (confCount * 2 > n && spyRecentDirRet !== null && spyRecentDirRet > EPS)
    ) {
      peerReversal = 'CONFIRMING'
    } else {
      peerReversal = 'FLAT'
    }
  }

  let crowdingRisk: XenonPeerContext['crowdingRisk'] = 'UNAVAILABLE'
  if (groupLeadership !== 'UNAVAILABLE') {
    const spyBars =
      candidateSymbol !== 'SPY' && index.eligibleSet.has('SPY') && !index.corrupted.has('SPY')
        ? index.closesBySymbol.get('SPY')
        : undefined
    const candSpySteps: number[] = []
    const spySteps: number[] = []
    const candGroupSteps: number[] = []
    const groupMedianSteps: number[] = []

    for (let m = index.startMinute + 1; m <= index.endMinute; m++) {
      const cPrev = candBars.get(m - 1)
      const cCurr = candBars.get(m)
      if (cPrev === undefined || cCurr === undefined) continue
      const rc = Math.log(cCurr / cPrev)

      if (spyBars !== undefined) {
        const sPrev = spyBars.get(m - 1)
        const sCurr = spyBars.get(m)
        if (sPrev !== undefined && sCurr !== undefined) {
          candSpySteps.push(rc)
          spySteps.push(Math.log(sCurr / sPrev))
        }
      }

      const peerStepRets: number[] = []
      for (const peerMap of groupPeerMaps) {
        const pPrev = peerMap.get(m - 1)
        const pCurr = peerMap.get(m)
        if (pPrev !== undefined && pCurr !== undefined) {
          peerStepRets.push(Math.log(pCurr / pPrev))
        }
      }
      if (peerStepRets.length >= PEER_CONTEXT_CONFIG.minGroupPeers) {
        candGroupSteps.push(rc)
        groupMedianSteps.push(median(peerStepRets))
      }
    }

    const corrSpy = pearsonCorrelation(candSpySteps, spySteps, 0)
    const corrGroup = pearsonCorrelation(candGroupSteps, groupMedianSteps, 0)
    const corrs = [corrSpy, corrGroup].filter((v): v is number => v !== null)
    if (corrs.length > 0) {
      const maxCorr = Math.max(...corrs)
      const crowded = maxCorr >= PEER_CONTEXT_CONFIG.crowdedCorrelationAtLeast
      if (crowded && groupLeadership !== 'LEADING') {
        crowdingRisk = 'PASSENGER'
      } else if (!crowded && groupLeadership === 'LEADING') {
        crowdingRisk = 'INDEPENDENT'
      } else {
        crowdingRisk = 'SHARED_TREND'
      }
    }
  }

  return {
    coverage,
    marketAlignment,
    groupLeadership,
    peerReversal,
    crowdingRisk,
  }
}

/**
 * Derive compact, causal, direction-normalized cross-sectional peer context from
 * same-cut eligible session bars, strictly excluding the candidate symbol from peer pools.
 */
export const peerContextForCandidate = (input: PeerContextInput): XenonPeerContext =>
  peerContextFromIndex(buildPeerContextIndex(input), input.candidateSymbol, input.side)
