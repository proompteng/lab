export type FundedF1PairRejection =
  | 'WRONG_RELATIVE_DIRECTION'
  | 'ABSENT_OR_ORPHAN_LEG'
  | 'HEDGE_REVERSES_OR_ZEROES_NET'
  | 'UNFILLED_HEDGE_BELOW_MIN_NOTIONAL'

export interface FundedF1PairEvaluation {
  readonly admitted: boolean
  readonly reason: FundedF1PairRejection | null
}

/**
 * Validates realized F1 pair invariants in exact bigint micros using shipped policy limits only:
 * - hedge and directional legs must sit on opposite sides
 * - both hedge and directional exposure must be positive (no absent or orphan leg)
 * - hedge must strictly reduce directional net without zeroing or reversing it
 * - an unfilled hedge clipped below the shipped minimum order notional is rejected
 */
export const evaluateFundedF1Pair = (input: {
  readonly hedgeSide: 'LONG' | 'SHORT'
  readonly dirSide: 'LONG' | 'SHORT'
  readonly hedgeNotionalMicros: bigint
  readonly dirNotionalMicros: bigint
  readonly hedgeExposureNotionalMicros?: bigint | undefined
  readonly dirExposureNotionalMicros?: bigint | undefined
  readonly unfilledHedgeNotionalMicros?: bigint | undefined
  readonly minOrderNotionalMicros?: bigint | undefined
}): FundedF1PairEvaluation => {
  const {
    hedgeSide,
    dirSide,
    hedgeNotionalMicros,
    dirNotionalMicros,
    hedgeExposureNotionalMicros,
    dirExposureNotionalMicros,
    unfilledHedgeNotionalMicros,
    minOrderNotionalMicros,
  } = input
  if (hedgeSide === dirSide) {
    return { admitted: false, reason: 'WRONG_RELATIVE_DIRECTION' }
  }
  if (
    hedgeNotionalMicros <= 0n ||
    dirNotionalMicros <= 0n ||
    (hedgeExposureNotionalMicros !== undefined && hedgeExposureNotionalMicros <= 0n) ||
    (dirExposureNotionalMicros !== undefined && dirExposureNotionalMicros <= 0n)
  ) {
    return { admitted: false, reason: 'ABSENT_OR_ORPHAN_LEG' }
  }
  const worstHedge =
    hedgeExposureNotionalMicros !== undefined && hedgeExposureNotionalMicros > hedgeNotionalMicros
      ? hedgeExposureNotionalMicros
      : hedgeNotionalMicros
  const worstDir =
    dirExposureNotionalMicros !== undefined && dirExposureNotionalMicros < dirNotionalMicros
      ? dirExposureNotionalMicros
      : dirNotionalMicros
  if (hedgeNotionalMicros >= dirNotionalMicros || worstHedge >= worstDir) {
    return { admitted: false, reason: 'HEDGE_REVERSES_OR_ZEROES_NET' }
  }
  if (
    unfilledHedgeNotionalMicros !== undefined &&
    minOrderNotionalMicros !== undefined &&
    minOrderNotionalMicros > 0n &&
    unfilledHedgeNotionalMicros < minOrderNotionalMicros
  ) {
    return { admitted: false, reason: 'UNFILLED_HEDGE_BELOW_MIN_NOTIONAL' }
  }
  return { admitted: true, reason: null }
}
