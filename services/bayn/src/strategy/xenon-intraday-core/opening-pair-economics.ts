export const OPENING_F1_EQUITY_FEE_FLOOR_BPS = 0.5
export const OPENING_F1_MIN_HEDGE_OFFSET_BPS = 1_000n
export const OPENING_F1_MAX_HEDGE_RATIO_BPS = 7_500n
export const OPENING_F1_MIN_PLANNED_RATIO_NUM = 1n
export const OPENING_F1_MIN_PLANNED_RATIO_DEN = 2n

const OPENING_F1_MAX_HEDGE_RATIO = Number(OPENING_F1_MAX_HEDGE_RATIO_BPS) / 10_000

export type OpeningF1DirectionalRejection = 'WRONG_DIRECTIONAL_MOVE' | 'WRONG_RELATIVE_DIRECTION' | 'VANISHED_NET_EDGE'

export type OpeningF1BasketRejection = 'INVALID_HEDGE_RATIO' | 'VANISHED_PAIR_NET_EDGE'

export type FundedF1PairRejection =
  | 'WRONG_RELATIVE_DIRECTION'
  | 'UNUSABLE_HEDGE'
  | 'HEDGE_REVERSES_OR_ZEROES_NET'
  | 'OVERHEDGED_VANISHED_DIRECTIONAL_NET'
  | 'INSUFFICIENT_HEDGE_OFFSET'

export interface OpeningF1DirectionalEvaluation {
  readonly admitted: boolean
  readonly reason: OpeningF1DirectionalRejection | null
  readonly dirMoveBps: number
  readonly relativeMoveBps: number
  readonly netDirEdgeBps: number
}

export interface OpeningF1BasketEdgeEvaluation {
  readonly admitted: boolean
  readonly reason: OpeningF1BasketRejection | null
  readonly hedgeRatio: number
  readonly grossPairEdgeBps: number
  readonly totalCostBps: number
  readonly netPairEdgeBps: number
}

export interface FundedF1PairEvaluation {
  readonly admitted: boolean
  readonly reason: FundedF1PairRejection | null
}

/** Round-trip opening spread cost using the `2 * spreadBps` convention plus equity sell fee floor. */
export const roundTripOpeningSpreadCostBps = (spreadBps: number): number => {
  if (!Number.isFinite(spreadBps) || spreadBps < 0) return Number.POSITIVE_INFINITY
  return 2 * spreadBps + OPENING_F1_EQUITY_FEE_FLOOR_BPS
}

/** Screens an observed F1 directional leg for economic direction, relative offset, and net edge after costs. */
export const evaluateObservedF1DirectionalLeg = (input: {
  readonly dm: 1 | -1
  readonly dirObBps: number
  readonly hedgeObBps: number
  readonly dirSpreadBps: number
  readonly pinned: boolean
}): OpeningF1DirectionalEvaluation => {
  const dirMoveBps = input.dm * input.dirObBps
  const relativeMoveBps = input.dm * (input.dirObBps - input.hedgeObBps)
  if (input.pinned) {
    return {
      admitted: true,
      reason: null,
      dirMoveBps,
      relativeMoveBps,
      netDirEdgeBps: dirMoveBps,
    }
  }
  const costBps = roundTripOpeningSpreadCostBps(input.dirSpreadBps)
  const netDirEdgeBps = dirMoveBps - costBps
  if (!Number.isFinite(dirMoveBps) || dirMoveBps <= 0) {
    return { admitted: false, reason: 'WRONG_DIRECTIONAL_MOVE', dirMoveBps, relativeMoveBps, netDirEdgeBps }
  }
  if (!Number.isFinite(relativeMoveBps) || relativeMoveBps < 0) {
    return { admitted: false, reason: 'WRONG_RELATIVE_DIRECTION', dirMoveBps, relativeMoveBps, netDirEdgeBps }
  }
  if (!Number.isFinite(netDirEdgeBps) || netDirEdgeBps <= 0) {
    return { admitted: false, reason: 'VANISHED_NET_EDGE', dirMoveBps, relativeMoveBps, netDirEdgeBps }
  }
  return { admitted: true, reason: null, dirMoveBps, relativeMoveBps, netDirEdgeBps }
}

/** Checks paired F1 opening hedge ratio and net pair edge after notional-weighted round-trip costs. */
export const evaluateObservedF1BasketEdge = (input: {
  readonly dm: 1 | -1
  readonly hedge: {
    readonly notionalUsd: number
    readonly obBps: number
    readonly spreadBps: number
    readonly pinned: boolean
  }
  readonly dirs: readonly {
    readonly notionalUsd: number
    readonly obBps: number
    readonly spreadBps: number
    readonly pinned: boolean
  }[]
}): OpeningF1BasketEdgeEvaluation => {
  const { dm, hedge, dirs } = input
  const totalDirUsd = dirs.reduce((sum, leg) => sum + leg.notionalUsd, 0)
  if (
    dirs.length === 0 ||
    !Number.isFinite(hedge.notionalUsd) ||
    hedge.notionalUsd <= 0 ||
    !Number.isFinite(totalDirUsd) ||
    totalDirUsd <= 0
  ) {
    return {
      admitted: false,
      reason: 'INVALID_HEDGE_RATIO',
      hedgeRatio: Number.NaN,
      grossPairEdgeBps: Number.NaN,
      totalCostBps: Number.POSITIVE_INFINITY,
      netPairEdgeBps: Number.NEGATIVE_INFINITY,
    }
  }
  const hedgeRatio = hedge.notionalUsd / totalDirUsd
  if (!Number.isFinite(hedgeRatio) || hedgeRatio <= 0 || hedgeRatio > OPENING_F1_MAX_HEDGE_RATIO) {
    return {
      admitted: false,
      reason: 'INVALID_HEDGE_RATIO',
      hedgeRatio,
      grossPairEdgeBps: Number.NaN,
      totalCostBps: Number.POSITIVE_INFINITY,
      netPairEdgeBps: Number.NEGATIVE_INFINITY,
    }
  }
  const allPinned = hedge.pinned && dirs.every((leg) => leg.pinned)
  const weightedDirOb = dirs.reduce((sum, leg) => sum + leg.notionalUsd * (dm * leg.obBps), 0) / totalDirUsd
  const weightedDirCost =
    dirs.reduce(
      (sum, leg) => sum + leg.notionalUsd * (leg.pinned ? 0 : roundTripOpeningSpreadCostBps(leg.spreadBps)),
      0,
    ) / totalDirUsd
  const hedgeCost = hedge.pinned ? 0 : roundTripOpeningSpreadCostBps(hedge.spreadBps)
  const grossPairEdgeBps = weightedDirOb - hedgeRatio * (dm * hedge.obBps)
  const totalCostBps = weightedDirCost + hedgeRatio * hedgeCost
  const netPairEdgeBps = grossPairEdgeBps - totalCostBps
  if (allPinned) {
    return { admitted: true, reason: null, hedgeRatio, grossPairEdgeBps, totalCostBps, netPairEdgeBps }
  }
  if (!Number.isFinite(netPairEdgeBps) || netPairEdgeBps <= 0) {
    return {
      admitted: false,
      reason: 'VANISHED_PAIR_NET_EDGE',
      hedgeRatio,
      grossPairEdgeBps,
      totalCostBps,
      netPairEdgeBps,
    }
  }
  return { admitted: true, reason: null, hedgeRatio, grossPairEdgeBps, totalCostBps, netPairEdgeBps }
}

/** Validates realized F1 pair direction, non-reversal, directional net survival, and hedge offset in exact micros. */
export const evaluateFundedF1PairEconomics = (input: {
  readonly hedgeSide: 'LONG' | 'SHORT'
  readonly dirSide: 'LONG' | 'SHORT'
  readonly hedgeNotionalMicros: bigint
  readonly dirNotionalMicros: bigint
  readonly plannedHedgeNotionalMicros?: bigint | undefined
  readonly plannedOrigDirNotionalMicros?: bigint | undefined
}): FundedF1PairEvaluation => {
  const {
    hedgeSide,
    dirSide,
    hedgeNotionalMicros,
    dirNotionalMicros,
    plannedHedgeNotionalMicros,
    plannedOrigDirNotionalMicros,
  } = input
  if (hedgeSide === dirSide) {
    return { admitted: false, reason: 'WRONG_RELATIVE_DIRECTION' }
  }
  if (hedgeNotionalMicros <= 0n || dirNotionalMicros <= 0n) {
    return { admitted: false, reason: 'UNUSABLE_HEDGE' }
  }
  if (hedgeNotionalMicros >= dirNotionalMicros) {
    return { admitted: false, reason: 'HEDGE_REVERSES_OR_ZEROES_NET' }
  }
  if (hedgeNotionalMicros * 10_000n > dirNotionalMicros * OPENING_F1_MAX_HEDGE_RATIO_BPS) {
    return { admitted: false, reason: 'OVERHEDGED_VANISHED_DIRECTIONAL_NET' }
  }
  if (hedgeNotionalMicros * 10_000n < dirNotionalMicros * OPENING_F1_MIN_HEDGE_OFFSET_BPS) {
    return { admitted: false, reason: 'INSUFFICIENT_HEDGE_OFFSET' }
  }
  if (
    plannedHedgeNotionalMicros !== undefined &&
    plannedOrigDirNotionalMicros !== undefined &&
    plannedHedgeNotionalMicros > 0n &&
    plannedOrigDirNotionalMicros > 0n &&
    hedgeNotionalMicros * plannedOrigDirNotionalMicros * OPENING_F1_MIN_PLANNED_RATIO_DEN <
      dirNotionalMicros * plannedHedgeNotionalMicros * OPENING_F1_MIN_PLANNED_RATIO_NUM
  ) {
    return { admitted: false, reason: 'INSUFFICIENT_HEDGE_OFFSET' }
  }
  return { admitted: true, reason: null }
}
