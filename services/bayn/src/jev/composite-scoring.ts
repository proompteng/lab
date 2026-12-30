import { BigDecimal, Result, Schema } from 'effect'

import { JevContractError, type JevResponse } from './contract'
import type { NativeEntryProposal } from './native-entry-proposal'

export const compositeEvidenceVersion = 'bayn.jev-proposal-evidence.v3'
export const isCompositeState = (state: unknown) =>
  typeof state === 'object' &&
  state !== null &&
  'schemaVersion' in state &&
  state.schemaVersion === compositeEvidenceVersion

export const CompositeGateEvidence = Schema.Struct({
  schemaVersion: Schema.Literal(compositeEvidenceVersion),
  proposals: Schema.Record(
    Schema.String,
    Schema.Struct({
      stopBeyondStructure: Schema.Boolean,
      stopTouchedSinceStructure: Schema.Boolean,
      deterministicTargetObstruction: Schema.Literals(['PRESENT', 'ABSENT', 'UNKNOWN']),
    }),
  ),
})

export const verifiedStopPolicy = {
  stopSupportAbove: 0.5,
  requireBeyondStructure: true,
  rejectTouchedSinceStructure: true,
  confirmation: 'setup-and-structural-mean',
} as const

// Keep the original setup floor. A strong setup may corroborate a positive stop judgment
// only when the source bars independently verify that the invalidation level is intact.
export const hasJointConfirmation = (setup: number, stop: number, floor: number) =>
  stop > verifiedStopPolicy.stopSupportAbove &&
  BigDecimal.isGreaterThanOrEqualTo(
    BigDecimal.sum(BigDecimal.fromNumberUnsafe(setup), BigDecimal.fromNumberUnsafe(stop)),
    BigDecimal.multiply(BigDecimal.fromNumberUnsafe(floor), BigDecimal.fromNumberUnsafe(2)),
  )

export const compositeQuestionNames = (setup: NativeEntryProposal['source']['setup']) => {
  const prefix = `equity_${setup.toLowerCase()}`
  return {
    setup: `${prefix}_confirmed`,
    stop: `${prefix}_stop_invalidates`,
    cleanliness: `${prefix}_setup_cleanliness`,
    momentum: `${prefix}_momentum_conviction`,
    path: `${prefix}_path_clarity`,
  }
}

export const compositeRankPolicy = {
  weighting: 'equal-per-dimension',
  scoreMaximum: 4,
  decimalPlaces: 6,
  rounding: 'half-ceil',
  regime: 'one-minus-exhaustion-reversal',
} as const

const units = (value: number) => {
  const { decimalPlaces: scale, rounding: mode } = compositeRankPolicy
  return BigDecimal.scale(BigDecimal.round(BigDecimal.fromNumberUnsafe(value), { scale, mode }), scale).value
}

// Keep the numerator of the six-way mean over 24,000,000. A rank, not a win probability.
export const compositeRank = (input: {
  readonly setup: number
  readonly stop: number
  readonly cleanliness: number
  readonly momentum: number
  readonly path: number
  readonly exhaustion: number
}) =>
  BigInt(compositeRankPolicy.scoreMaximum) *
    (units(input.setup) + units(input.stop) + units(1) - units(input.exhaustion)) +
  units(input.cleanliness) +
  units(input.momentum) +
  units(input.path)

export const readCompositeRank = (proposal: NativeEntryProposal, { answers }: JevResponse) => {
  const names = compositeQuestionNames(proposal.source.setup)
  const setup = answers[names.setup]
  const stop = answers[names.stop]
  const cleanliness = answers[names.cleanliness]
  const momentum = answers[names.momentum]
  const path = answers[names.path]
  const regime = answers['intraday_regime']
  if (
    setup?.type !== 'noul' ||
    stop?.type !== 'noul' ||
    cleanliness?.type !== 'score' ||
    momentum?.type !== 'score' ||
    path?.type !== 'score' ||
    regime?.type !== 'choice' ||
    regime.probabilities['exhaustion_reversal'] === undefined
  )
    return Result.fail(new JevContractError({ message: 'Incomplete Jev composite judgment' }))
  return Result.succeed(
    compositeRank({
      setup: setup.noul,
      stop: stop.noul,
      cleanliness: cleanliness.score,
      momentum: momentum.score,
      path: path.score,
      exhaustion: regime.probabilities['exhaustion_reversal'],
    }),
  )
}
