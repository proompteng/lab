import { Result, Schema } from 'effect'

import { quantizeAlpacaLimitPriceMicros } from '../broker/alpaca-price'
import { canonicalHashV1Result } from '../hash'
import { NonNegativeIntegerSchema, PositiveIntegerSchema, strictParseOptions } from '../schemas'

export const JevProfitabilitySetupSchema = Schema.Literals([
  'RESISTANCE_REJECTION',
  'BASE_BREAKOUT',
  'SUPPORT_RECOVERY',
  'BASE_BREAKDOWN',
  'ORB30_BREAKDOWN_SHORT',
])
export type JevProfitabilitySetup = typeof JevProfitabilitySetupSchema.Type

const Disabled = Schema.Struct({ mode: Schema.Literal('disabled') })
const RewardRiskBand = Schema.Struct({
  minInclusiveBps: NonNegativeIntegerSchema,
  maxExclusiveBps: PositiveIntegerSchema,
}).check(Schema.makeFilter((band) => band.minInclusiveBps < band.maxExclusiveBps || 'RR band must have positive width'))

export const JevProfitabilityPolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-profitability-policy.v1'),
  maximumHoldingMinutes: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(60)),
  breakevenRatchet: Schema.Union([
    Disabled,
    Schema.Struct({
      mode: Schema.Literal('entry_breakeven'),
      activateFavorableBps: PositiveIntegerSchema,
      offsetBps: NonNegativeIntegerSchema,
    }),
  ]),
  trailingStop: Schema.Union([
    Disabled,
    Schema.Struct({
      mode: Schema.Literal('peak_favorable'),
      activateFavorableBps: PositiveIntegerSchema,
      trailDistanceBps: PositiveIntegerSchema,
    }).check(
      Schema.makeFilter(
        (trail) => trail.trailDistanceBps <= trail.activateFavorableBps || 'trail distance must not exceed activation',
      ),
    ),
  ]),
  setupAdmission: Schema.Struct({
    setups: Schema.Record(JevProfitabilitySetupSchema, Schema.Literals(['allow', 'exclude'])),
    excludedRewardRiskBands: Schema.Array(RewardRiskBand),
  }),
})
export type JevProfitabilityPolicy = typeof JevProfitabilityPolicySchema.Type
export const decodeJevProfitabilityPolicy = Schema.decodeUnknownSync(JevProfitabilityPolicySchema, strictParseOptions)

const bpsScale = 10_000n
const isSetup = Schema.is(JevProfitabilitySetupSchema)

export interface JevProfitabilityCandidate {
  readonly setup: JevProfitabilitySetup
  readonly modeledRewardMicros: bigint
  readonly modeledRiskMicros: bigint
}

export type JevCandidateAdmission =
  | { readonly admitted: true }
  | { readonly admitted: false; readonly reason: 'SETUP_EXCLUDED' | 'RR_BAND_EXCLUDED' | 'INVALID_ECONOMICS' }

export const evaluateCandidateAdmission = (
  policy: JevProfitabilityPolicy,
  candidate: JevProfitabilityCandidate,
): JevCandidateAdmission => {
  const { setup, modeledRewardMicros, modeledRiskMicros } = candidate
  if (
    typeof modeledRewardMicros !== 'bigint' ||
    typeof modeledRiskMicros !== 'bigint' ||
    modeledRewardMicros <= 0n ||
    modeledRiskMicros <= 0n
  ) {
    return { admitted: false, reason: 'INVALID_ECONOMICS' }
  }
  if (!isSetup(setup) || policy.setupAdmission.setups[setup] !== 'allow') {
    return { admitted: false, reason: 'SETUP_EXCLUDED' }
  }
  const scaledReward = modeledRewardMicros * bpsScale
  return policy.setupAdmission.excludedRewardRiskBands.some(
    ({ minInclusiveBps, maxExclusiveBps }) =>
      scaledReward >= modeledRiskMicros * BigInt(minInclusiveBps) &&
      scaledReward < modeledRiskMicros * BigInt(maxExclusiveBps),
  )
    ? { admitted: false, reason: 'RR_BAND_EXCLUDED' }
    : { admitted: true }
}

export const JevProfitabilitySideSchema = Schema.Literals(['LONG', 'SHORT'])
export type JevProfitabilitySide = typeof JevProfitabilitySideSchema.Type

export interface CausalStopInput {
  readonly side: JevProfitabilitySide
  readonly entryPriceMicros: bigint
  readonly initialStopMicros: bigint
  readonly currentStopMicros: bigint
  readonly peakFavorablePriceMicros: bigint
  readonly policy: Pick<JevProfitabilityPolicy, 'breakevenRatchet' | 'trailingStop'>
}

/** Call only after the current bar survives its already-active orders. The returned equity stop first applies next bar. */
export const computeCausalRatchetedStopMicros = ({
  side,
  entryPriceMicros,
  initialStopMicros,
  currentStopMicros,
  peakFavorablePriceMicros,
  policy: { breakevenRatchet, trailingStop },
}: CausalStopInput): bigint => {
  const direction = side === 'LONG' ? 1n : -1n
  const tighter = (left: bigint, right: bigint) => (direction * (left - right) >= 0n ? left : right)
  if (
    entryPriceMicros <= 0n ||
    initialStopMicros <= 0n ||
    currentStopMicros <= 0n ||
    peakFavorablePriceMicros <= 0n ||
    direction * (entryPriceMicros - initialStopMicros) <= 0n
  ) {
    throw new RangeError('Invalid causal stop prices')
  }
  const favorableMove = direction * (peakFavorablePriceMicros - entryPriceMicros)
  const activated = (bps: number) => favorableMove * bpsScale >= entryPriceMicros * BigInt(bps)
  // Round toward less protection at each step. Both distances are measured in bps of the sealed entry.
  const quantize = (price: bigint) => quantizeAlpacaLimitPriceMicros(price, side === 'LONG' ? 'DOWN' : 'UP')
  let stop = tighter(currentStopMicros, initialStopMicros)
  if (breakevenRatchet.mode === 'entry_breakeven' && activated(breakevenRatchet.activateFavorableBps)) {
    const offset = entryPriceMicros * BigInt(breakevenRatchet.offsetBps)
    if (offset > favorableMove * bpsScale) throw new RangeError('Breakeven offset exceeds the completed favorable move')
    stop = tighter(stop, quantize(entryPriceMicros + direction * (offset / bpsScale)))
  }
  if (trailingStop.mode === 'peak_favorable' && activated(trailingStop.activateFavorableBps)) {
    const distance = (entryPriceMicros * BigInt(trailingStop.trailDistanceBps) + bpsScale - 1n) / bpsScale
    stop = tighter(stop, quantize(peakFavorablePriceMicros - direction * distance))
  }
  return stop
}

const disabled = Object.freeze({ mode: 'disabled' } as const)
const allSetups = Object.freeze({
  RESISTANCE_REJECTION: 'allow',
  BASE_BREAKOUT: 'allow',
  SUPPORT_RECOVERY: 'allow',
  BASE_BREAKDOWN: 'allow',
  ORB30_BREAKDOWN_SHORT: 'allow',
} as const)

// These are offline research policies, not registered Jev protocols or mandate identities.
export const v44IncumbentPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-profitability-policy.v1',
  maximumHoldingMinutes: 15,
  breakevenRatchet: disabled,
  trailingStop: disabled,
  setupAdmission: Object.freeze({ setups: allSetups, excludedRewardRiskBands: Object.freeze([]) }),
} satisfies JevProfitabilityPolicy)

export const v45CandidateHold45Breakeven30Policy = Object.freeze({
  ...v44IncumbentPolicy,
  maximumHoldingMinutes: 45,
  breakevenRatchet: Object.freeze({ mode: 'entry_breakeven', activateFavorableBps: 30, offsetBps: 0 }),
} satisfies JevProfitabilityPolicy)

export const v45CandidateHold45Breakeven30FilteredPolicy = Object.freeze({
  ...v45CandidateHold45Breakeven30Policy,
  setupAdmission: Object.freeze({
    setups: Object.freeze({ ...allSetups, BASE_BREAKDOWN: 'exclude', ORB30_BREAKDOWN_SHORT: 'exclude' }),
    excludedRewardRiskBands: Object.freeze([Object.freeze({ minInclusiveBps: 2_500, maxExclusiveBps: 5_000 })]),
  }),
} satisfies JevProfitabilityPolicy)

export const v45CandidateHold60SymmetricBreakeven30Policy = Object.freeze({
  ...v45CandidateHold45Breakeven30Policy,
  maximumHoldingMinutes: 60,
} satisfies JevProfitabilityPolicy)

export const describeJevProfitabilityPolicy = (id: string, policy: JevProfitabilityPolicy) => ({
  id,
  policy,
  policyHash: Result.getOrThrow(canonicalHashV1Result(policy)),
})

const register = (id: string, policy: JevProfitabilityPolicy) => {
  decodeJevProfitabilityPolicy(policy)
  return Object.freeze(describeJevProfitabilityPolicy(id, policy))
}

export const jevProfitabilityPolicyPresets = Object.freeze({
  incumbent: register('v44-incumbent', v44IncumbentPolicy),
  hold45: register('v45-hold45-be30', v45CandidateHold45Breakeven30Policy),
  hold45Filtered: register('v45-hold45-be30-filtered', v45CandidateHold45Breakeven30FilteredPolicy),
  hold60: register('v45-hold60-symmetric-be30', v45CandidateHold60SymmetricBreakeven30Policy),
})
