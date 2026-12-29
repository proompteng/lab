import {
  OBSERVED_P2_RANKING_CONFIG,
  type XenonExposurePreference,
} from '../strategy/xenon-intraday-core/observed-ranking'
import type { XenonOrderSide, XenonPlannedEnterOrder } from '../strategy/xenon-intraday-core/signals'
import { portfolioRiskClusterForSymbol, type PortfolioRiskPolicy } from './portfolio-risk-allocator'
import { matchedPeerCorrelation, PEER_CONTEXT_CONFIG, type PeerContextIndex } from './xenon-peer-context'

type Exposure = Pick<XenonPlannedEnterOrder, 'symbol' | 'side'>

const exposureLimit = (
  peers: PeerContextIndex | null,
  originatingMinute: number,
  observedRolling: boolean,
  policy: PortfolioRiskPolicy,
) => {
  const limit = observedRolling ? OBSERVED_P2_RANKING_CONFIG.maxCoreLegsPerCluster : policy.maxSameDirectionPerCluster
  const shares = (left: Exposure, right: Exposure): boolean | null => {
    if (peers === null) return null
    const correlation = matchedPeerCorrelation(peers, left.symbol, right.symbol, originatingMinute)
    if (correlation === null) return null
    const directional = left.side === right.side ? correlation : -correlation
    return directional >= PEER_CONTEXT_CONFIG.crowdedCorrelationAtLeast
  }

  const crowded = (candidate: Exposure, reserved: readonly Exposure[]) => {
    const linked = reserved.filter((leg) => shares(candidate, leg) === true)
    if (linked.length >= limit) return true
    // A new leg can't push an existing exposure past the limit either.
    return linked.some(
      (leg) => 1 + reserved.filter((other) => other !== leg && shares(leg, other) === true).length >= limit,
    )
  }
  return { shares, crowded }
}

export const preferIndependentXenonLeg = (
  peers: PeerContextIndex,
  originatingMinute: number,
  rolling: boolean,
  policy: PortfolioRiskPolicy,
): XenonExposurePreference => {
  const { shares, crowded } = exposureLimit(peers, originatingMinute, rolling, policy)
  return (leader, alternatives, side, reserved) => {
    if (!crowded({ symbol: leader.sym, side }, reserved)) return leader
    // Unknown coverage is not diversification. Keep the leader for Jev if
    // no eligible alternative is measurably independent of the other slots.
    return (
      alternatives.find((other) => reserved.every((leg) => shares({ symbol: other.sym, side }, leg) === false)) ??
      leader
    )
  }
}

export const independentXenonChoices = (input: {
  readonly choices: readonly (readonly XenonPlannedEnterOrder[])[]
  readonly held: ReadonlyMap<string, XenonOrderSide>
  readonly policy: PortfolioRiskPolicy
  readonly peers: PeerContextIndex | null
  readonly originatingMinute: number
  readonly observedQuality: ((order: XenonPlannedEnterOrder) => bigint) | undefined
}) => {
  const { choices, held, policy, peers, originatingMinute, observedQuality } = input
  const { shares, crowded } = exposureLimit(peers, originatingMinute, observedQuality !== undefined, policy)
  const positions = Array.from(held, ([symbol, side]) => ({ symbol, side }))

  // Each funding choice contains only pending admissions. Broker positions
  // already include every reconciled partial, so reserve each exactly once.
  const allowed = choices.filter((choice) => {
    if (positions.length + choice.length > policy.maxConcurrentPositions) return false
    const reserved: Exposure[] = [...positions]
    for (const order of choice) {
      const cluster = portfolioRiskClusterForSymbol(order.symbol)
      const sameCluster = reserved.filter(
        (leg) => leg.side === order.side && portfolioRiskClusterForSymbol(leg.symbol) === cluster,
      )
      if (sameCluster.length >= policy.maxSameDirectionPerCluster || crowded(order, reserved)) return false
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
