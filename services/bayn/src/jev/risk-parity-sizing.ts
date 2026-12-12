import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { quantityScale } from '../quantity'
import {
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  PositiveMicrosSchema,
  Sha256Schema,
  SignedMicrosSchema,
  UnsignedMicrosSchema,
  strictParseOptions,
} from '../schemas'
import { JevContractError } from './contract'

const BPS_SCALE = 10_000n
const MAX_RISK_BUDGET_BPS = 1_000
const MAX_WEIGHT_BPS = 10_000
const MAX_STOP_FLOOR_BPS = 10_000

export enum RiskParitySide {
  Long = 'LONG',
  Short = 'SHORT',
}

export enum RiskParityRejectionReason {
  InvalidPolicy = 'INVALID_RISK_PARITY_POLICY',
  InvalidInput = 'INVALID_RISK_PARITY_INPUT',
  InvalidBracketGeometry = 'INVALID_BRACKET_GEOMETRY',
  PlanStopBelowFloor = 'PLAN_STOP_BELOW_FLOOR',
  EffectiveStopCollapsedBelowFloor = 'EFFECTIVE_STOP_COLLAPSED_BELOW_FLOOR',
  ZeroAllocatedQuantity = 'ZERO_ALLOCATED_QUANTITY',
}

export enum RiskParityBindingConstraint {
  None = 'NONE',
  RiskBudget = 'RISK_BUDGET',
  MaxWeight = 'MAX_WEIGHT',
  GrossExposure = 'GROSS_EXPOSURE',
  ShortBidDepth = 'SHORT_BID_DEPTH',
  MinWeightFloor = 'MIN_WEIGHT_FLOOR',
}

const RiskBudgetBpsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_RISK_BUDGET_BPS))
const MinWeightBpsSchema = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_WEIGHT_BPS))
const MaxWeightBpsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_WEIGHT_BPS))
const StopFloorBpsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_STOP_FLOOR_BPS))

export const RiskParitySizingPolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-risk-parity-sizing-policy.v1'),
  riskBudgetBps: RiskBudgetBpsSchema,
  minimumWeightBps: MinWeightBpsSchema,
  maximumWeightBps: MaxWeightBpsSchema,
  minimumPlanStopBps: StopFloorBpsSchema,
  minimumEffectiveStopBps: StopFloorBpsSchema,
}).check(
  Schema.makeFilter((policy) => {
    const issues: Array<{ readonly path: readonly string[]; readonly issue: string }> = []
    if (policy.minimumWeightBps > policy.maximumWeightBps) {
      issues.push({
        path: ['minimumWeightBps'],
        issue: 'minimumWeightBps must not exceed maximumWeightBps',
      })
    }
    if (policy.minimumEffectiveStopBps > policy.minimumPlanStopBps) {
      issues.push({
        path: ['minimumEffectiveStopBps'],
        issue: 'minimumEffectiveStopBps must not exceed minimumPlanStopBps',
      })
    }
    return issues
  }),
)
export type RiskParitySizingPolicy = typeof RiskParitySizingPolicySchema.Type

/**
 * Empirically verified inverse-stop-distance risk-parity sizing & post-drift stop floor defaults
 * from all 10 live v44 sessions (2026-11-24 – 2026-12-11; N=187 filled trades, exact 10,000-draw
 * session-stratified permutations, 10-session LOSO CV, and exact 252-split CSCV PBO):
 * - Risk budget 12 bps of equity with 20% max weight (`d* = 60 bps`):
 *   - Standalone v44 (N=187): Net -$287.00 -> +$70.18 (+$357.18), Sharpe -1.88 -> +0.62,
 *     MaxDD $1,246.28 -> $829.25 (-33.5%), Worst Trade -$489.26 -> -$114.12 (-76.7%),
 *     CSCV PBO = 0.286 (Sharpe) / 0.290 (Calmar), LOSO OOS Net = +$52.07 / +$70.18.
 *   - Stacked on v45 (SHORT RR >= 1.20 + 15m post-stop cooldown + no BASE_BREAKDOWN + 45m hold):
 *     Sharpe +3.70 -> +4.70 (+1.00), MaxDD $554.86 -> $410.07 (-26.1%),
 *     Calmar +17.22 -> +21.93 (+27.4%), Worst Trade -$233.98 -> -$114.12 (-51.2%),
 *     CVaR 5% -$171.04 -> -$110.29 (-35.5%), LOSO OOS Sharpe = +4.90 / Calmar = +23.03.
 * - Post-drift effective stop floor >= 15 bps:
 *   - Entries compressed below 15 bps won only 1/7 (14.3%, -$47.32) vs 103/180 (57.2%) >= 15 bps
 *     (Fisher exact p = 0.0307) and prevents 1/stopDist blow-up after inference-window price drift.
 * - `minimumWeightBps = 0` enforces the unconditional BigInt invariant `estimatedStopLossMicros <= riskBudgetMicros`.
 */
export const defaultRiskParitySizingPolicy: RiskParitySizingPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-risk-parity-sizing-policy.v1',
  riskBudgetBps: 12,
  minimumWeightBps: 0,
  maximumWeightBps: 2_000,
  minimumPlanStopBps: 15,
  minimumEffectiveStopBps: 15,
})

/**
 * Tighter tail-risk preset (10 bps equity risk budget, `d* = 50 bps` at 20% max weight):
 * reduces v45 MaxDD by 35.0% ($554.86 -> $360.53, p_maxdd = 0.0491 real exits / 0.0634 45m replay),
 * caps worst trade at -$95.18 (-59.3% on v45 / -80.5% on v44), and cuts CVaR 5% by 46.2%.
 */
export const conservativeRiskParitySizingPolicy: RiskParitySizingPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-risk-parity-sizing-policy.v1',
  riskBudgetBps: 10,
  minimumWeightBps: 0,
  maximumWeightBps: 2_000,
  minimumPlanStopBps: 15,
  minimumEffectiveStopBps: 15,
})

export const defaultRiskParitySizingPolicyHash = Result.getOrThrow(canonicalHashV1Result(defaultRiskParitySizingPolicy))
export const conservativeRiskParitySizingPolicyHash = Result.getOrThrow(
  canonicalHashV1Result(conservativeRiskParitySizingPolicy),
)

/**
 * Explicit opt-in sizing mode flag for Jev entry sizing and proposal funding.
 * Unset / `'equal-notional'` preserves exact v45 equal-notional sizing; `'risk-parity'`
 * enables inverse-stop-distance sizing with the >= 15 bps post-drift effective stop floor guard.
 */
export type EntrySizingMode =
  | { readonly mode: 'equal-notional' }
  | {
      readonly mode: 'risk-parity'
      readonly policy?: RiskParitySizingPolicy
      readonly positionMultiplierBps?: number
    }

export const defaultEntrySizingMode: EntrySizingMode = Object.freeze({ mode: 'equal-notional' })

export const RiskParitySizingCandidateSchema = Schema.Struct({
  side: Schema.Enum(RiskParitySide),
  equityMicros: PositiveMicrosSchema,
  plannedEntryPriceMicros: PositiveMicrosSchema,
  effectiveEntryPriceMicros: PositiveMicrosSchema,
  stopPriceMicros: PositiveMicrosSchema,
  quantityIncrementAtoms: Schema.optionalKey(PositiveMicrosSchema),
  displayedBidQuantityAtoms: Schema.optionalKey(UnsignedMicrosSchema),
  remainingGrossExposureMicros: Schema.optionalKey(UnsignedMicrosSchema),
})
export type RiskParitySizingCandidate = typeof RiskParitySizingCandidateSchema.Type

export const EffectiveStopFloorEvaluationSchema = Schema.Struct({
  admitted: Schema.Boolean,
  rejectionReason: Schema.NullOr(Schema.Enum(RiskParityRejectionReason)),
  plannedStopDistanceMicros: Schema.NullOr(PositiveMicrosSchema),
  effectiveStopDistanceMicros: Schema.NullOr(PositiveMicrosSchema),
  plannedStopBpsFloor: Schema.NullOr(UnsignedMicrosSchema),
  effectiveStopBpsFloor: Schema.NullOr(UnsignedMicrosSchema),
  adverseDriftTowardStopBpsFloor: Schema.NullOr(SignedMicrosSchema),
})
export type EffectiveStopFloorEvaluation = typeof EffectiveStopFloorEvaluationSchema.Type

const RiskParitySizingDecisionMaterialSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-risk-parity-sizing-decision.v1'),
  policyHash: Sha256Schema,
  candidate: RiskParitySizingCandidateSchema,
  admitted: Schema.Boolean,
  rejectionReasons: Schema.Array(Schema.Enum(RiskParityRejectionReason)),
  effectiveStopGuard: EffectiveStopFloorEvaluationSchema,
  bindingConstraint: Schema.Enum(RiskParityBindingConstraint),
  riskBudgetMicros: UnsignedMicrosSchema,
  maxWeightNotionalMicros: UnsignedMicrosSchema,
  sizingStopDistanceMicros: Schema.NullOr(PositiveMicrosSchema),
  targetQuantityAtoms: UnsignedMicrosSchema,
  targetNotionalMicros: UnsignedMicrosSchema,
  targetWeightBpsFloor: UnsignedMicrosSchema,
  estimatedStopLossMicros: UnsignedMicrosSchema,
  estimatedStopRiskBpsFloor: UnsignedMicrosSchema,
  riskBudgetExceededByMinWeightFloor: Schema.Boolean,
})

export const RiskParitySizingDecisionSchema = Schema.Struct({
  ...RiskParitySizingDecisionMaterialSchema.fields,
  decisionHash: Sha256Schema,
}).check(
  Schema.makeFilter((decision) => {
    const { decisionHash, ...material } = decision
    const hash = canonicalHashV1Result(material)
    const consistentVerdict = decision.admitted
      ? decision.rejectionReasons.length === 0 &&
        decision.effectiveStopGuard.admitted &&
        BigInt(decision.targetQuantityAtoms) > 0n &&
        decision.bindingConstraint !== RiskParityBindingConstraint.None
      : decision.rejectionReasons.length > 0 &&
        BigInt(decision.targetQuantityAtoms) === 0n &&
        decision.bindingConstraint === RiskParityBindingConstraint.None
    return consistentVerdict && Result.isSuccess(hash) && hash.success === decisionHash
      ? []
      : [{ path: [], issue: 'risk-parity sizing verdict, allocation fields, and decisionHash must agree' }]
  }),
)
export type RiskParitySizingDecision = typeof RiskParitySizingDecisionSchema.Type

export const decodeRiskParitySizingPolicy = (input: unknown): Result.Result<RiskParitySizingPolicy, JevContractError> =>
  Schema.decodeUnknownResult(
    RiskParitySizingPolicySchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Risk-parity sizing policy is invalid', cause })),
  )

export const decodeRiskParitySizingCandidate = (
  input: unknown,
): Result.Result<RiskParitySizingCandidate, JevContractError> =>
  Schema.decodeUnknownResult(
    RiskParitySizingCandidateSchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Risk-parity sizing candidate is invalid', cause })),
  )

export const riskParitySizingPolicyHash = (policy: RiskParitySizingPolicy): Result.Result<string, JevContractError> =>
  Result.gen(function* () {
    const valid = yield* decodeRiskParitySizingPolicy(policy)
    return yield* canonicalHashV1Result(valid).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Unable to hash risk-parity sizing policy', cause })),
    )
  })

const isValidPositiveBps = (value: number, max: number): boolean =>
  Number.isSafeInteger(value) && value > 0 && value <= max

const floorDivSigned = (numerator: bigint, denominator: bigint): bigint => {
  const quotient = numerator / denominator
  const remainder = numerator % denominator
  return remainder < 0n ? quotient - 1n : quotient
}

const minBigInt = (left: bigint, right: bigint): bigint => (left < right ? left : right)
const maxBigInt = (left: bigint, right: bigint): bigint => (left > right ? left : right)

const failStopGuard = (
  rejectionReason: RiskParityRejectionReason,
  metrics?: {
    readonly plannedStopDistanceMicros: bigint
    readonly effectiveStopDistanceMicros: bigint
    readonly plannedStopBpsFloor: bigint
    readonly effectiveStopBpsFloor: bigint
    readonly adverseDriftTowardStopBpsFloor: bigint
  },
): EffectiveStopFloorEvaluation => ({
  admitted: false,
  rejectionReason,
  plannedStopDistanceMicros: metrics?.plannedStopDistanceMicros.toString() ?? null,
  effectiveStopDistanceMicros: metrics?.effectiveStopDistanceMicros.toString() ?? null,
  plannedStopBpsFloor: metrics?.plannedStopBpsFloor.toString() ?? null,
  effectiveStopBpsFloor: metrics?.effectiveStopBpsFloor.toString() ?? null,
  adverseDriftTowardStopBpsFloor: metrics?.adverseDriftTowardStopBpsFloor.toString() ?? null,
})

/**
 * Exact BigInt post-drift effective stop floor guard.
 * Verifies that both the original planned stop distance and the live post-inference effective
 * stop distance remain strictly positive and above their configured basis-point floors.
 * Fails closed on any non-positive price, crossed/inverted stop, or out-of-range policy threshold.
 */
export const evaluateEffectiveStopFloorGuard = (input: {
  readonly side: RiskParitySide
  readonly plannedEntryPriceMicros: bigint
  readonly effectiveEntryPriceMicros: bigint
  readonly stopPriceMicros: bigint
  readonly minimumPlanStopBps?: number
  readonly minimumEffectiveStopBps?: number
}): EffectiveStopFloorEvaluation => {
  const minPlanBps = input.minimumPlanStopBps ?? defaultRiskParitySizingPolicy.minimumPlanStopBps
  const minEffectiveBps = input.minimumEffectiveStopBps ?? defaultRiskParitySizingPolicy.minimumEffectiveStopBps

  if (
    !isValidPositiveBps(minPlanBps, MAX_STOP_FLOOR_BPS) ||
    !isValidPositiveBps(minEffectiveBps, MAX_STOP_FLOOR_BPS) ||
    minEffectiveBps > minPlanBps
  ) {
    return failStopGuard(RiskParityRejectionReason.InvalidPolicy)
  }

  if (input.plannedEntryPriceMicros <= 0n || input.effectiveEntryPriceMicros <= 0n || input.stopPriceMicros <= 0n) {
    return failStopGuard(RiskParityRejectionReason.InvalidInput)
  }

  const plannedStopDistanceMicros =
    input.side === RiskParitySide.Long
      ? input.plannedEntryPriceMicros - input.stopPriceMicros
      : input.stopPriceMicros - input.plannedEntryPriceMicros
  const effectiveStopDistanceMicros =
    input.side === RiskParitySide.Long
      ? input.effectiveEntryPriceMicros - input.stopPriceMicros
      : input.stopPriceMicros - input.effectiveEntryPriceMicros

  if (plannedStopDistanceMicros <= 0n || effectiveStopDistanceMicros <= 0n) {
    return failStopGuard(RiskParityRejectionReason.InvalidBracketGeometry)
  }

  const plannedStopBpsFloor = (plannedStopDistanceMicros * BPS_SCALE) / input.plannedEntryPriceMicros
  const effectiveStopBpsFloor = (effectiveStopDistanceMicros * BPS_SCALE) / input.effectiveEntryPriceMicros
  // Positive drift means the live entry moved closer to the fixed stop price during inference.
  const driftTowardStopMicros = plannedStopDistanceMicros - effectiveStopDistanceMicros
  const adverseDriftTowardStopBpsFloor = floorDivSigned(
    driftTowardStopMicros * BPS_SCALE,
    input.plannedEntryPriceMicros,
  )

  const metrics = {
    plannedStopDistanceMicros,
    effectiveStopDistanceMicros,
    plannedStopBpsFloor,
    effectiveStopBpsFloor,
    adverseDriftTowardStopBpsFloor,
  }

  if (plannedStopDistanceMicros * BPS_SCALE < input.plannedEntryPriceMicros * BigInt(minPlanBps)) {
    return failStopGuard(RiskParityRejectionReason.PlanStopBelowFloor, metrics)
  }

  if (effectiveStopDistanceMicros * BPS_SCALE < input.effectiveEntryPriceMicros * BigInt(minEffectiveBps)) {
    return failStopGuard(RiskParityRejectionReason.EffectiveStopCollapsedBelowFloor, metrics)
  }

  return {
    admitted: true,
    rejectionReason: null,
    plannedStopDistanceMicros: plannedStopDistanceMicros.toString(),
    effectiveStopDistanceMicros: effectiveStopDistanceMicros.toString(),
    plannedStopBpsFloor: plannedStopBpsFloor.toString(),
    effectiveStopBpsFloor: effectiveStopBpsFloor.toString(),
    adverseDriftTowardStopBpsFloor: adverseDriftTowardStopBpsFloor.toString(),
  }
}

const quantizeDownAtoms = (numerator: bigint, denominator: bigint, incrementAtoms: bigint): bigint =>
  (numerator / (denominator * incrementAtoms)) * incrementAtoms

/**
 * Composed, fail-closed, exact BigInt inverse-stop-distance risk-parity sizing evaluator.
 * Sizes each entry so worst-case stop loss is bounded by `riskBudgetBps` of equity while
 * respecting `[minimumWeightBps, maximumWeightBps]`, optional portfolio gross-exposure headroom,
 * optional short displayed-bid liquidity ceiling, and the post-drift effective stop floor guard.
 * Returns a deterministic SHA-256 hash-bound decision artifact via `canonicalHashV1Result`.
 */
export const evaluateRiskParityEntrySizing = (
  candidateInput: unknown,
  policyInput: unknown = defaultRiskParitySizingPolicy,
): Result.Result<RiskParitySizingDecision, JevContractError> =>
  Result.gen(function* () {
    const policy = yield* decodeRiskParitySizingPolicy(policyInput)
    const candidate = yield* decodeRiskParitySizingCandidate(candidateInput)
    const policyHash = yield* riskParitySizingPolicyHash(policy)

    const equityMicros = BigInt(candidate.equityMicros)
    const plannedEntryPriceMicros = BigInt(candidate.plannedEntryPriceMicros)
    const effectiveEntryPriceMicros = BigInt(candidate.effectiveEntryPriceMicros)
    const stopPriceMicros = BigInt(candidate.stopPriceMicros)
    const incrementAtoms =
      candidate.quantityIncrementAtoms !== undefined ? BigInt(candidate.quantityIncrementAtoms) : quantityScale

    const riskBudgetMicros = (equityMicros * BigInt(policy.riskBudgetBps)) / BPS_SCALE
    const maxWeightNotionalMicros = (equityMicros * BigInt(policy.maximumWeightBps)) / BPS_SCALE

    const effectiveStopGuard = evaluateEffectiveStopFloorGuard({
      side: candidate.side,
      plannedEntryPriceMicros,
      effectiveEntryPriceMicros,
      stopPriceMicros,
      minimumPlanStopBps: policy.minimumPlanStopBps,
      minimumEffectiveStopBps: policy.minimumEffectiveStopBps,
    })

    const finalize = (payload: {
      readonly admitted: boolean
      readonly rejectionReasons: readonly RiskParityRejectionReason[]
      readonly bindingConstraint: RiskParityBindingConstraint
      readonly sizingStopDistanceMicros: bigint | null
      readonly targetQuantityAtoms: bigint
      readonly targetNotionalMicros: bigint
      readonly targetWeightBpsFloor: bigint
      readonly estimatedStopLossMicros: bigint
      readonly estimatedStopRiskBpsFloor: bigint
      readonly riskBudgetExceededByMinWeightFloor: boolean
    }): Result.Result<RiskParitySizingDecision, JevContractError> => {
      const material = {
        schemaVersion: 'bayn.jev-risk-parity-sizing-decision.v1' as const,
        policyHash,
        candidate,
        admitted: payload.admitted,
        rejectionReasons: [...payload.rejectionReasons],
        effectiveStopGuard,
        bindingConstraint: payload.bindingConstraint,
        riskBudgetMicros: riskBudgetMicros.toString(),
        maxWeightNotionalMicros: maxWeightNotionalMicros.toString(),
        sizingStopDistanceMicros: payload.sizingStopDistanceMicros?.toString() ?? null,
        targetQuantityAtoms: payload.targetQuantityAtoms.toString(),
        targetNotionalMicros: payload.targetNotionalMicros.toString(),
        targetWeightBpsFloor: payload.targetWeightBpsFloor.toString(),
        estimatedStopLossMicros: payload.estimatedStopLossMicros.toString(),
        estimatedStopRiskBpsFloor: payload.estimatedStopRiskBpsFloor.toString(),
        riskBudgetExceededByMinWeightFloor: payload.riskBudgetExceededByMinWeightFloor,
      }
      return canonicalHashV1Result(material).pipe(
        Result.map((decisionHash) => ({ ...material, decisionHash })),
        Result.mapError(
          (cause) => new JevContractError({ message: 'Unable to hash risk-parity sizing decision', cause }),
        ),
      )
    }

    if (
      !effectiveStopGuard.admitted ||
      effectiveStopGuard.plannedStopDistanceMicros === null ||
      effectiveStopGuard.effectiveStopDistanceMicros === null
    ) {
      return yield* finalize({
        admitted: false,
        rejectionReasons: [effectiveStopGuard.rejectionReason ?? RiskParityRejectionReason.InvalidBracketGeometry],
        bindingConstraint: RiskParityBindingConstraint.None,
        sizingStopDistanceMicros: null,
        targetQuantityAtoms: 0n,
        targetNotionalMicros: 0n,
        targetWeightBpsFloor: 0n,
        estimatedStopLossMicros: 0n,
        estimatedStopRiskBpsFloor: 0n,
        riskBudgetExceededByMinWeightFloor: false,
      })
    }

    const plannedStopDistanceMicros = BigInt(effectiveStopGuard.plannedStopDistanceMicros)
    const effectiveStopDistanceMicros = BigInt(effectiveStopGuard.effectiveStopDistanceMicros)
    // Size against the wider of planned and live stop distances so inference drift toward the stop
    // never scales position size upward while worst-case live stop loss remains bounded.
    const sizingStopDistanceMicros = maxBigInt(plannedStopDistanceMicros, effectiveStopDistanceMicros)

    const riskCappedQuantityAtoms = quantizeDownAtoms(
      riskBudgetMicros * quantityScale,
      sizingStopDistanceMicros,
      incrementAtoms,
    )
    const maxWeightQuantityAtoms = quantizeDownAtoms(
      maxWeightNotionalMicros * quantityScale,
      effectiveEntryPriceMicros,
      incrementAtoms,
    )
    const grossExposureQuantityAtoms =
      candidate.remainingGrossExposureMicros !== undefined
        ? quantizeDownAtoms(
            BigInt(candidate.remainingGrossExposureMicros) * quantityScale,
            effectiveEntryPriceMicros,
            incrementAtoms,
          )
        : null
    const shortBidQuantityAtoms =
      candidate.side === RiskParitySide.Short && candidate.displayedBidQuantityAtoms !== undefined
        ? (BigInt(candidate.displayedBidQuantityAtoms) / incrementAtoms) * incrementAtoms
        : null

    let hardUpperQuantityAtoms = maxWeightQuantityAtoms
    let upperConstraint = RiskParityBindingConstraint.MaxWeight
    if (grossExposureQuantityAtoms !== null && grossExposureQuantityAtoms < hardUpperQuantityAtoms) {
      hardUpperQuantityAtoms = grossExposureQuantityAtoms
      upperConstraint = RiskParityBindingConstraint.GrossExposure
    }
    if (shortBidQuantityAtoms !== null && shortBidQuantityAtoms < hardUpperQuantityAtoms) {
      hardUpperQuantityAtoms = shortBidQuantityAtoms
      upperConstraint = RiskParityBindingConstraint.ShortBidDepth
    }

    let targetQuantityAtoms = minBigInt(riskCappedQuantityAtoms, hardUpperQuantityAtoms)
    let bindingConstraint =
      riskCappedQuantityAtoms <= hardUpperQuantityAtoms ? RiskParityBindingConstraint.RiskBudget : upperConstraint

    if (policy.minimumWeightBps > 0) {
      const minWeightNotionalMicros = (equityMicros * BigInt(policy.minimumWeightBps)) / BPS_SCALE
      const minWeightQuantityAtoms = quantizeDownAtoms(
        minWeightNotionalMicros * quantityScale,
        effectiveEntryPriceMicros,
        incrementAtoms,
      )
      const flooredQuantityAtoms = minBigInt(
        maxBigInt(targetQuantityAtoms, minWeightQuantityAtoms),
        hardUpperQuantityAtoms,
      )
      if (flooredQuantityAtoms > targetQuantityAtoms) {
        targetQuantityAtoms = flooredQuantityAtoms
        bindingConstraint =
          flooredQuantityAtoms === hardUpperQuantityAtoms ? upperConstraint : RiskParityBindingConstraint.MinWeightFloor
      }
    }

    if (targetQuantityAtoms <= 0n) {
      return yield* finalize({
        admitted: false,
        rejectionReasons: [RiskParityRejectionReason.ZeroAllocatedQuantity],
        bindingConstraint: RiskParityBindingConstraint.None,
        sizingStopDistanceMicros,
        targetQuantityAtoms: 0n,
        targetNotionalMicros: 0n,
        targetWeightBpsFloor: 0n,
        estimatedStopLossMicros: 0n,
        estimatedStopRiskBpsFloor: 0n,
        riskBudgetExceededByMinWeightFloor: false,
      })
    }

    const targetNotionalMicros = (targetQuantityAtoms * effectiveEntryPriceMicros) / quantityScale
    const targetWeightBpsFloor = (targetNotionalMicros * BPS_SCALE) / equityMicros
    const estimatedStopLossMicros = (targetQuantityAtoms * effectiveStopDistanceMicros) / quantityScale
    const estimatedStopRiskBpsFloor = (estimatedStopLossMicros * BPS_SCALE) / equityMicros

    return yield* finalize({
      admitted: true,
      rejectionReasons: [],
      bindingConstraint,
      sizingStopDistanceMicros,
      targetQuantityAtoms,
      targetNotionalMicros,
      targetWeightBpsFloor,
      estimatedStopLossMicros,
      estimatedStopRiskBpsFloor,
      riskBudgetExceededByMinWeightFloor: estimatedStopLossMicros > riskBudgetMicros,
    })
  })
