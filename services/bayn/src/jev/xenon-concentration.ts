import {
  OBSERVED_P2_RANKING_CONFIG,
  type XenonExposurePreference,
} from '../strategy/xenon-intraday-core/observed-ranking'
import {
  divRoundHalfToEven,
  type XenonOrderSide,
  type XenonPlannedEnterOrder,
} from '../strategy/xenon-intraday-core/signals'
import { portfolioRiskClusterForSymbol, type PortfolioRiskPolicy } from './portfolio-risk-allocator'
import { isJevProtocolV62OrNewer, type ProtocolVersionInput } from './protocol-features'
import { maximumUnverifiedGap, type XenonHistory } from './xenon-history'
import {
  matchedPeerCorrelation,
  PEER_CONTEXT_CONFIG,
  V62_PEER_CONTEXT_CONFIG,
  type PeerContextIndex,
} from './xenon-peer-context'

type Exposure = Pick<XenonPlannedEnterOrder, 'symbol' | 'side'>

// Compare the marginal change in held-book variance per new dollar. All legs
// share the same completed closes, so the positive covariance divisor cancels.
// Never give an unmeasured leg a diversification advantage.
export const heldCovariance = (
  history: XenonHistory | undefined,
  sessionDate: string,
  positions: ReadonlyMap<string, { readonly quantityAtoms: string; readonly marketValueMicros: string }>,
  candidates: readonly Exposure[],
): ReadonlyMap<string, bigint> | undefined => {
  if (
    positions.size === 0 ||
    candidates.length < 2 ||
    history === undefined ||
    history.length <= PEER_CONTEXT_CONFIG.minCorrelationSteps
  )
    return undefined
  const returns = new Map<string, bigint[]>()
  for (const symbol of [...positions.keys(), ...candidates.map((leg) => leg.symbol)]) {
    const moves: bigint[] = []
    let prev = 0n
    for (const [i, day] of history.entries()) {
      if (day.sessionDate >= sessionDate || (i > 0 && day.sessionDate <= history[i - 1]!.sessionDate)) return undefined
      const close = day.symbols[symbol]?.close
      if (close === undefined || close <= 0 || !Number.isSafeInteger(Math.round(close * 1e6))) return undefined
      const current = BigInt(Math.round(close * 1e6))
      if (current === 0n) return undefined
      if (prev > 0n) {
        if (Math.abs(Number(current - prev)) >= maximumUnverifiedGap * Number(prev)) return undefined
        moves.push(divRoundHalfToEven((current - prev) * 1_000_000n, prev))
      }
      prev = current
    }
    if (moves.every((move) => move === moves[0])) return undefined
    returns.set(symbol, moves)
  }
  const book = Array<bigint>(history.length - 1).fill(0n)
  for (const [symbol, position] of positions) {
    const qty = BigInt(position.quantityAtoms)
    const value = BigInt(position.marketValueMicros)
    if (qty === 0n || value === 0n) return undefined
    const signed = qty < 0n === value < 0n ? value : -value
    for (const [i, change] of returns.get(symbol)!.entries()) book[i] = book[i]! + signed * change
  }
  const total = book.reduce((sum, value) => sum + value, 0n)
  const centered = book.map((value) => value * BigInt(book.length) - total)
  return new Map(
    candidates.map(({ symbol, side }) => {
      const cross = returns.get(symbol)!.reduce((sum, move, i) => sum + move * centered[i]!, 0n)
      return [symbol, side === 'LONG' ? cross : -cross]
    }),
  )
}

const exposureLimit = (
  peers: PeerContextIndex | null,
  originatingMinute: number,
  observedRolling: boolean,
  policy: PortfolioRiskPolicy,
  protocol?: ProtocolVersionInput,
) => {
  const isV62 = protocol !== undefined && isJevProtocolV62OrNewer(protocol)
  const clusterLimit = observedRolling
    ? Math.min(OBSERVED_P2_RANKING_CONFIG.maxCoreLegsPerCluster, policy.maxSameDirectionPerCluster)
    : policy.maxSameDirectionPerCluster
  // Under v62, keep `maxCoreLegsPerCluster = 1` strictly inside the per-cluster loop while
  // letting cross-cluster peer correlation admit 2-3 diversified legs across distinct clusters.
  const peerLimit = isV62 ? policy.maxSameDirectionPerCluster : clusterLimit
  // All combinations share one immutable cut. Measure each unordered pair once, before applying sides.
  const pairs = new Map<string, number | null>()
  const shares = (left: Exposure, right: Exposure): boolean | null => {
    if (peers === null) return null
    const a = left.symbol
    const b = right.symbol
    const key = a < b ? `${a}:${b}` : `${b}:${a}`
    let correlation = pairs.get(key)
    if (correlation === undefined) {
      correlation = matchedPeerCorrelation(peers, a, b, originatingMinute)
      pairs.set(key, correlation)
    }
    if (correlation === null) return null
    const directional = left.side === right.side ? correlation : -correlation
    const leftCluster = portfolioRiskClusterForSymbol(a)
    const rightCluster = portfolioRiskClusterForSymbol(b)
    const distinctClusters = leftCluster !== undefined && rightCluster !== undefined && leftCluster !== rightCluster
    const threshold =
      isV62 && distinctClusters
        ? V62_PEER_CONTEXT_CONFIG.crossClusterCrowdedCorrelationAtLeast
        : PEER_CONTEXT_CONFIG.crowdedCorrelationAtLeast
    return directional >= threshold
  }

  const peerLimitReached = (candidate: Exposure, reserved: readonly Exposure[]) => {
    const linked = reserved.filter((leg) => shares(candidate, leg) === true)
    if (linked.length >= peerLimit) return true
    // A new leg can't push an existing exposure past the limit either.
    return linked.some(
      (leg) => 1 + reserved.filter((other) => other !== leg && shares(leg, other) === true).length >= peerLimit,
    )
  }
  const crowded = (candidate: Exposure, reserved: readonly Exposure[]) => {
    // The cluster is known before intraday correlations warm up. Both existing positions
    // and the earlier legs in this choice count toward the same directional limit.
    const cluster = portfolioRiskClusterForSymbol(candidate.symbol)
    let count = 0
    for (const leg of reserved) {
      if (leg.side !== candidate.side || portfolioRiskClusterForSymbol(leg.symbol) !== cluster) continue
      count += 1
      if (count >= clusterLimit) return true
    }
    return peerLimitReached(candidate, reserved)
  }
  return { shares, crowded, peerLimitReached }
}

export const preferIndependentXenonLegs = (
  peers: PeerContextIndex,
  originatingMinute: number,
  rolling: boolean,
  policy: PortfolioRiskPolicy,
  protocol?: ProtocolVersionInput,
): XenonExposurePreference => {
  const exposure = exposureLimit(peers, originatingMinute, rolling, policy, protocol)
  const { shares } = exposure
  const crowded = rolling ? exposure.crowded : exposure.peerLimitReached
  return (slots, side, held) => {
    const leaders = slots.map((slot) => slot.leader)
    const assess = (choice: typeof leaders) => {
      const legs = choice.map(({ sym }) => ({ symbol: sym, side }))
      // An order already blocked by a fill cannot reserve exposure against another slot.
      const possible = legs.filter((leg) => !crowded(leg, held))
      return legs.map((leg) => {
        const reserved = [...held, ...possible.filter((other) => other !== leg)]
        if (crowded(leg, reserved)) return 'CROWDED'
        return reserved.every((other) => shares(leg, other) === false) ? 'INDEPENDENT' : 'UNPROVEN'
      })
    }

    // Two independent replacements can each track the leader of the other slot.
    // Compare the eligible combinations in rank order, at most two core slots and one ETF.
    const initial = assess(leaders)
    let choices = [leaders]
    for (const [i, slot] of slots.entries()) {
      if (initial[i] !== 'CROWDED' || slot.alternatives.length === 0) continue
      choices = choices.flatMap((choice) => [choice, ...slot.alternatives.map((other) => choice.with(i, other))])
    }
    let best = leaders
    let conflicts = initial.filter((state) => state === 'CROWDED').length
    for (const choice of choices) {
      if (choice === leaders) continue
      const states = assess(choice)
      if (states.some((state, i) => choice[i] !== leaders[i] && state !== 'INDEPENDENT')) continue
      const remaining = states.filter((state) => state === 'CROWDED').length
      if (remaining === 0) return choice
      if (remaining < conflicts) {
        best = choice
        conflicts = remaining
      }
    }
    return best
  }
}

export const independentXenonChoices = (input: {
  readonly choices: readonly (readonly XenonPlannedEnterOrder[])[]
  readonly held: ReadonlyMap<string, XenonOrderSide>
  readonly policy: PortfolioRiskPolicy
  readonly peers: PeerContextIndex | null
  readonly originatingMinute: number
  readonly observedQuality: ((order: XenonPlannedEnterOrder) => bigint) | undefined
  readonly protocol?: ProtocolVersionInput
}) => {
  const { choices, held, policy, peers, originatingMinute, observedQuality, protocol } = input
  const { shares, crowded } = exposureLimit(peers, originatingMinute, observedQuality !== undefined, policy, protocol)
  const positions = Array.from(held, ([symbol, side]) => ({ symbol, side }))

  // Each funding choice contains only pending admissions. Broker positions
  // already include every reconciled partial, so reserve each exactly once.
  const allowed = choices.filter((choice) => {
    if (positions.length + choice.length > policy.maxConcurrentPositions) return false
    const reserved: Exposure[] = [...positions]
    for (const order of choice) {
      if (crowded(order, reserved)) return false
      reserved.push(order)
    }
    return true
  })

  // Only break Jev ties with fully measured evidence. In particular, prefer
  // an independent pair to their equally ranked common proxy.
  if (observedQuality !== undefined && allowed.length < choices.length) {
    const pending = [...new Set(choices.flat())]
    if (pending.every((leg, i) => pending.slice(i + 1).every((other) => shares(leg, other) !== null))) {
      allowed.sort((a, b) => Number(observedQuality(b[0]!) - observedQuality(a[0]!)) || b.length - a.length)
    }
  }
  return allowed
}
