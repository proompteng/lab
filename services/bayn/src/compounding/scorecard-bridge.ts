import { Data, Result, Schema } from 'effect'

import { IsoDateSchema } from '../schemas'
import { floorDiv } from '../system-assessment/sequential-confidence'
import { COMPOUNDING_SCALE } from './kernel'
import type { ShadowSession } from './shadow-advisor'

export class ScorecardBridgeError extends Data.TaggedError('ScorecardBridgeError')<{
  readonly message: string
}> {}

export interface LiveSessionBridgeInput {
  readonly sessionDate: string
  readonly sleeveId: string
  readonly manifestGen: number
  readonly openingEquityMicros: string | null
  readonly netRealizedMicros: string | null
  readonly directFeesMicros: string
  readonly unallocatedPostedFeesMicros: string
  readonly reconciliationExact: boolean | null
  readonly pendingFees: number
  readonly eodNonFlatCount: number
}

export interface ChallengerObservationBridgeInput {
  readonly sleeveId: string
  readonly manifestGen: number
  readonly status: 'MEASURED' | 'NO_FILLS' | 'INCOMPLETE'
  readonly netPnlMicros: string | null
  readonly feesMicros: string
  readonly hasPendingExposure?: boolean
}

export interface BuildShadowSessionInput {
  readonly live: LiveSessionBridgeInput
  readonly challengers: readonly ChallengerObservationBridgeInput[]
  readonly carryReturnMicros?: string
  readonly returnBoundMicros?: string
  readonly marketAvailable?: boolean
  /** Additional portfolio-level costs NOT already deducted in sleeve net returns (defaults to '0'). */
  readonly additionalPortfolioCostMicros?: string
}

const clamp = (value: bigint, bound: bigint): bigint => (value < -bound ? -bound : value > bound ? bound : value)

/**
 * Strictly non-protocol bridge converting settled daily live (`JEV_V58`) and shadow challenger
 * session receipts into a validated `ShadowSession` for `evaluateShadowCompoundingStep`.
 *
 * Fails closed if the live session is not exact, flat, fee-settled, or positively funded, or if
 * any challenger observation is incomplete. Never grants broker or capital authority.
 */
export const buildShadowSessionFromScorecard = (
  input: BuildShadowSessionInput,
): Result.Result<ShadowSession, ScorecardBridgeError> => {
  const { live } = input
  const parsedDate = Schema.decodeUnknownResult(IsoDateSchema)(live.sessionDate)
  if (Result.isFailure(parsedDate)) {
    return Result.fail(new ScorecardBridgeError({ message: `Invalid ISO sessionDate: ${live.sessionDate}` }))
  }
  if (live.openingEquityMicros === null || live.openingEquityMicros === '0') {
    return Result.fail(new ScorecardBridgeError({ message: 'Live opening equity is missing or non-positive' }))
  }
  const openingEquity = BigInt(live.openingEquityMicros)
  if (openingEquity <= 0n) {
    return Result.fail(new ScorecardBridgeError({ message: 'Live opening equity must be strictly positive' }))
  }
  if (live.reconciliationExact !== true) {
    return Result.fail(new ScorecardBridgeError({ message: 'Live session reconciliation is not exact' }))
  }
  if (live.pendingFees > 0) {
    return Result.fail(new ScorecardBridgeError({ message: 'Live session still has pending fees' }))
  }
  if (live.eodNonFlatCount > 0) {
    return Result.fail(new ScorecardBridgeError({ message: 'Live session is not flat at EOD' }))
  }
  if (live.netRealizedMicros === null) {
    return Result.fail(new ScorecardBridgeError({ message: 'Live session net realized P&L is unavailable' }))
  }

  const returnBound = input.returnBoundMicros !== undefined ? BigInt(input.returnBoundMicros) : null
  if (returnBound !== null && returnBound <= 0n) {
    return Result.fail(new ScorecardBridgeError({ message: 'returnBoundMicros must be strictly positive' }))
  }

  const liveNet = BigInt(live.netRealizedMicros)
  const rawLiveReturn = floorDiv(liveNet * COMPOUNDING_SCALE, openingEquity)
  if (rawLiveReturn < -COMPOUNDING_SCALE) {
    return Result.fail(new ScorecardBridgeError({ message: 'Live session return is below -100%' }))
  }

  const seenSleeves = new Set<string>([live.sleeveId])
  const liveDiff = returnBound === null ? rawLiveReturn : clamp(rawLiveReturn, returnBound)
  const observations: ShadowSession['observations'][number][] = [
    {
      sleeveId: live.sleeveId,
      manifestGen: live.manifestGen,
      returnMicros: rawLiveReturn.toString(),
      decayDiffMicros: liveDiff.toString(),
      hasPendingExposure: false,
    },
  ]

  // Sleeve returns are already derived from net P&L (fees included). Do not double-charge trading fees here.
  const additionalCost =
    input.additionalPortfolioCostMicros !== undefined ? BigInt(input.additionalPortfolioCostMicros) : 0n
  if (additionalCost < 0n) {
    return Result.fail(new ScorecardBridgeError({ message: 'additionalPortfolioCostMicros must be non-negative' }))
  }
  for (const challenger of input.challengers) {
    if (seenSleeves.has(challenger.sleeveId)) {
      return Result.fail(
        new ScorecardBridgeError({ message: `Duplicate sleeveId in bridge input: ${challenger.sleeveId}` }),
      )
    }
    seenSleeves.add(challenger.sleeveId)
    if (challenger.status === 'INCOMPLETE' || challenger.netPnlMicros === null) {
      return Result.fail(
        new ScorecardBridgeError({ message: `Challenger ${challenger.sleeveId} session is incomplete` }),
      )
    }
    const challengerNet = BigInt(challenger.netPnlMicros)
    const rawReturn = floorDiv(challengerNet * COMPOUNDING_SCALE, openingEquity)
    if (rawReturn < -COMPOUNDING_SCALE) {
      return Result.fail(
        new ScorecardBridgeError({ message: `Challenger ${challenger.sleeveId} return is below -100%` }),
      )
    }
    const excessReturn = floorDiv((challengerNet - liveNet) * COMPOUNDING_SCALE, openingEquity)
    const decayDiff = returnBound === null ? excessReturn : clamp(excessReturn, returnBound)
    observations.push({
      sleeveId: challenger.sleeveId,
      manifestGen: challenger.manifestGen,
      returnMicros: rawReturn.toString(),
      decayDiffMicros: decayDiff.toString(),
      hasPendingExposure: challenger.hasPendingExposure ?? false,
    })
  }

  return Result.succeed({
    sessionDate: parsedDate.success,
    observations,
    marketAvailable: input.marketAvailable ?? true,
    carryReturnMicros: input.carryReturnMicros ?? '0',
    realizedCostMicros: additionalCost.toString(),
  })
}
