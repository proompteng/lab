import { Result, Schema } from 'effect'
import { sha256 } from '../hash'
import { quantityScale } from '../quantity'

import { notionalMicros, scaledNumber } from '../strategy/execution-model/fixed-point'
import { WEIGHT_SCALE } from '../strategy/execution-model/model'
import { Sha256Schema } from '../schemas'
import { reconciliationIncompleteRestrictionReason } from './authority'
import { pendingExposureBySymbol, type PendingOrderAmount } from './pending-exposure'
import type { OrderStatus } from './contracts'
import { legacyAuthorityGenerationV2SchemaVersion, legacyAuthorityGenerationV3SchemaVersion } from './legacy-wire'

export const QualificationBindingSchema = Schema.Struct({
  runId: Sha256Schema,
  lockId: Sha256Schema,
  resultHash: Sha256Schema,
})

export const QualifiedCapitalGrantSchema = Schema.TaggedStruct('Qualified', {
  qualification: QualificationBindingSchema,
})
export const ResearchCapitalGrantSchema = Schema.TaggedStruct('Research', {
  planHash: Sha256Schema,
})
export const CapitalGrantSchema = Schema.Union([QualifiedCapitalGrantSchema, ResearchCapitalGrantSchema])
export type CapitalGrant = typeof CapitalGrantSchema.Type

export interface ExecutionMandateAllocationFacts {
  readonly accountEquityMicros: bigint
  readonly dailyTradedNotionalMicros: bigint
  readonly maxGrossExposureMicros: bigint
  readonly maxNetExposureMicros: bigint
  readonly maxDailyTradedNotionalMicros: bigint | null
  readonly maxAdverseSlippageBps: bigint
  readonly targetWeights: Readonly<Record<string, number>>
  readonly signedTargetWeights?: Readonly<Record<string, number>>
  readonly disjointEntry?: boolean
  readonly positions: readonly {
    readonly quantityAtoms: string
    readonly symbol: string
    readonly marketValueMicros?: string
  }[]
  readonly openOrders?: readonly {
    readonly symbol: string
    readonly side: 'BUY' | 'SELL'
    readonly status: string
    readonly quantityAtoms?: string | undefined
    readonly filledQuantityAtoms: string
    readonly limitPriceMicros?: string | undefined
    readonly stopPriceMicros?: string | undefined
    readonly parentBrokerOrderId?: string | undefined
    readonly notionalMicros?: string | undefined
    readonly brokerOrderId: string
  }[]
  readonly referencePriceMicros: Readonly<Record<string, string>>
}

export type ExecutionMandateAllocationFailure =
  | ExecutionTargetAllocationFailure
  | {
      readonly _tag: 'CurrentExposureExceedsRemainingTurnover'
      readonly currentReferenceGrossExposureMicros: bigint
      readonly remainingReferenceTurnoverMicros: bigint
    }
  | { readonly _tag: 'InvalidPositionReferenceNotional'; readonly cause: unknown; readonly symbol: string }
  | { readonly _tag: 'MissingPositionReferencePrice'; readonly symbol: string }
  | { readonly _tag: 'OpenOrderNotionalUnavailable'; readonly symbol: string; readonly brokerOrderId: string }

const nonNegative = (value: bigint): bigint => (value < 0n ? 0n : value)
const absolute = (value: bigint): bigint => (value < 0n ? -value : value)
const BASIS_POINTS = 10_000n
const referenceNotionalWithinSlippage = (limit: bigint, slippageBps: bigint): bigint =>
  (nonNegative(limit) * BASIS_POINTS) / (BASIS_POINTS + nonNegative(slippageBps))

const currentReferenceGrossExposureMicros = (
  facts: ExecutionMandateAllocationFacts,
): Result.Result<bigint, ExecutionMandateAllocationFailure> =>
  facts.positions.reduce<Result.Result<bigint, ExecutionMandateAllocationFailure>>(
    (total, position) =>
      Result.flatMap(total, (current) => {
        const price = facts.referencePriceMicros[position.symbol]
        if (price === undefined) {
          if (facts.disjointEntry === true && position.marketValueMicros !== undefined) {
            return Result.succeed(current + absolute(BigInt(position.marketValueMicros)))
          }
          return Result.fail({ _tag: 'MissingPositionReferencePrice', symbol: position.symbol })
        }
        return Result.mapError(
          Result.map(
            notionalMicros(absolute(BigInt(position.quantityAtoms)), BigInt(price)),
            (notional) => current + notional,
          ),
          (cause): ExecutionMandateAllocationFailure => ({
            _tag: 'InvalidPositionReferenceNotional',
            cause,
            symbol: position.symbol,
          }),
        )
      }),
    Result.succeed(0n),
  )

const currentSignedNetExposureMicros = (facts: ExecutionMandateAllocationFacts): bigint =>
  facts.positions.reduce(
    (total, position) => total + (position.marketValueMicros === undefined ? 0n : BigInt(position.marketValueMicros)),
    0n,
  )

// Keep a type-only import of OrderStatus so mandate.ts and contracts.ts never form a runtime ESM cycle.
const TERMINAL_ORDER_STATUSES = new Set<string>([
  'REPLACED',
  'FILLED',
  'CANCELED',
  'REJECTED',
  'EXPIRED',
] satisfies readonly `${OrderStatus}`[])
const isTerminalOrderStatus = (status: string): boolean => TERMINAL_ORDER_STATUSES.has(status)

const existingOpenOrderExposure = (facts: ExecutionMandateAllocationFacts) => {
  const pending: PendingOrderAmount[] = []
  for (const order of facts.openOrders ?? []) {
    if (isTerminalOrderStatus(order.status)) continue
    const remainingAtoms =
      order.quantityAtoms === undefined ? undefined : BigInt(order.quantityAtoms) - BigInt(order.filledQuantityAtoms)
    if (remainingAtoms !== undefined && remainingAtoms <= 0n) continue
    const limit = BigInt(order.limitPriceMicros ?? '0')
    const stop = BigInt(order.stopPriceMicros ?? '0')
    const price = limit >= stop ? limit : stop
    const amount =
      remainingAtoms === undefined
        ? BigInt(order.notionalMicros ?? '0')
        : (remainingAtoms * price + quantityScale - 1n) / quantityScale
    if (amount <= 0n)
      return Result.fail({
        _tag: 'OpenOrderNotionalUnavailable' as const,
        symbol: order.symbol,
        brokerOrderId: order.brokerOrderId,
      })
    // Normalized OCO roots have no order class. Their stop points to the profit order's own broker ID.
    pending.push({
      symbol: order.symbol,
      side: order.side,
      amount,
      remainingAtoms,
      group: order.parentBrokerOrderId ?? order.brokerOrderId,
    })
  }
  let buyMicros = 0n
  let sellMicros = 0n
  let openingGrossMicros = 0n
  for (const exposure of pendingExposureBySymbol(facts.positions, pending).values()) {
    buyMicros += exposure.buyMicros
    sellMicros += exposure.sellMicros
    openingGrossMicros += exposure.openingGrossMicros
  }
  return Result.succeed({ buyMicros, sellMicros, openingGrossMicros })
}

export interface ExecutionMandateExposureEnvelope {
  readonly currentReferenceGrossExposureMicros: bigint
  readonly grossHeadroomMicros: bigint
  readonly longNetHeadroomMicros: bigint
  readonly shortNetHeadroomMicros: bigint
  readonly remainingDailyTradedNotionalMicros: bigint | null
  readonly pendingEnvelope: {
    readonly buyMicros: bigint
    readonly sellMicros: bigint
    readonly openingGrossMicros: bigint
  }
}

export const executionMandateExposureEnvelope = (
  facts: ExecutionMandateAllocationFacts,
): Result.Result<ExecutionMandateExposureEnvelope, ExecutionMandateAllocationFailure> =>
  Result.flatMap(currentReferenceGrossExposureMicros(facts), (currentReferenceGrossExposure) => {
    const pending = existingOpenOrderExposure(facts)
    if (Result.isFailure(pending)) return Result.fail(pending.failure)
    const pendingEnvelope = pending.success
    const grossHeadroomMicros =
      facts.disjointEntry === true
        ? nonNegative(
            facts.maxGrossExposureMicros - currentReferenceGrossExposure - pendingEnvelope.openingGrossMicros,
          )
        : nonNegative(facts.maxGrossExposureMicros)
    const currentNet = currentSignedNetExposureMicros(facts)
    const longNetHeadroomMicros =
      facts.disjointEntry === true
        ? nonNegative(facts.maxNetExposureMicros - (currentNet + pendingEnvelope.buyMicros))
        : nonNegative(facts.maxNetExposureMicros)
    const shortNetHeadroomMicros =
      facts.disjointEntry === true
        ? nonNegative(facts.maxNetExposureMicros - (-currentNet + pendingEnvelope.sellMicros))
        : nonNegative(facts.maxNetExposureMicros)
    const remainingDailyTradedNotionalMicros =
      facts.maxDailyTradedNotionalMicros === null
        ? null
        : nonNegative(facts.maxDailyTradedNotionalMicros - facts.dailyTradedNotionalMicros)
    return Result.succeed({
      currentReferenceGrossExposureMicros: currentReferenceGrossExposure,
      grossHeadroomMicros,
      longNetHeadroomMicros,
      shortNetHeadroomMicros,
      remainingDailyTradedNotionalMicros,
      pendingEnvelope,
    })
  })

/**
 * Bounds entry target construction by a sell-plus-buy turnover upper bound. Current reference gross exposure plus
 * weighted target capital bounds every absolute target delta, including rotations; an infeasible current portfolio is
 * rejected before target planning instead of producing a risk-blocked authority transition.
 */
export const executionMandateAllocationCapitalMicros = (
  facts: ExecutionMandateAllocationFacts,
): Result.Result<bigint, ExecutionMandateAllocationFailure> => {
  const remainingReferenceTurnover =
    facts.maxDailyTradedNotionalMicros === null
      ? null
      : referenceNotionalWithinSlippage(
          nonNegative(facts.maxDailyTradedNotionalMicros - facts.dailyTradedNotionalMicros),
          facts.maxAdverseSlippageBps,
        )
  const grossTargetWeight = Result.all(
    Object.entries(facts.targetWeights).map(([symbol, weight]) =>
      Result.mapError(
        scaledNumber(weight, `target weight for ${symbol}`, Number(WEIGHT_SCALE)),
        (cause): ExecutionTargetAllocationFailure => ({ _tag: 'InvalidTargetWeight', symbol, cause }),
      ),
    ),
  ).pipe(Result.map((weights) => weights.reduce((total, weight) => total + weight, 0n)))
  const signedTargetWeights =
    facts.disjointEntry !== true || facts.signedTargetWeights === undefined
      ? Result.succeed(undefined)
      : Result.all(
          Object.entries(facts.signedTargetWeights).map(([symbol, weight]) =>
            Result.map(
              Result.mapError(
                scaledNumber(Math.abs(weight), `signed target weight for ${symbol}`, Number(WEIGHT_SCALE)),
                (cause): ExecutionTargetAllocationFailure => ({ _tag: 'InvalidTargetWeight', symbol, cause }),
              ),
              (scaled) => ({ weight, scaled }),
            ),
          ),
        )
  return Result.flatMap(
    Result.all({
      currentReferenceGrossExposure: currentReferenceGrossExposureMicros(facts),
      grossTargetWeight,
      signedTargetWeights,
    }),
    ({
      currentReferenceGrossExposure,
      grossTargetWeight,
      signedTargetWeights,
    }): Result.Result<bigint, ExecutionMandateAllocationFailure> => {
      if (
        facts.disjointEntry !== true &&
        remainingReferenceTurnover !== null &&
        currentReferenceGrossExposure > remainingReferenceTurnover
      ) {
        return Result.fail({
          _tag: 'CurrentExposureExceedsRemainingTurnover',
          currentReferenceGrossExposureMicros: currentReferenceGrossExposure,
          remainingReferenceTurnoverMicros: remainingReferenceTurnover,
        })
      }
      if (grossTargetWeight === 0n) return Result.succeed(0n)
      const capitalForNotional = (notional: bigint): bigint =>
        (nonNegative(notional) * WEIGHT_SCALE) / grossTargetWeight
      const envelope = executionMandateExposureEnvelope(facts)
      if (Result.isFailure(envelope)) return Result.fail(envelope.failure)
      const { grossHeadroomMicros, longNetHeadroomMicros, shortNetHeadroomMicros } = envelope.success
      const netCapitalCap = (() => {
        if (signedTargetWeights === undefined) {
          return capitalForNotional(facts.maxNetExposureMicros)
        }
        // Bound proposed longs and shorts independently against the worst-case net envelope across
        // co-held positions and independently executable open orders, matching validateExecutionCapitalLimits.
        let longWeightUnits = 0n
        let shortWeightUnits = 0n
        for (const { weight, scaled } of signedTargetWeights) {
          if (weight > 0) longWeightUnits += scaled
          else if (weight < 0) shortWeightUnits += scaled
        }
        const currentNet = currentSignedNetExposureMicros(facts)
        const caps: bigint[] = []
        if (longWeightUnits > 0n) {
          caps.push((longNetHeadroomMicros * WEIGHT_SCALE) / longWeightUnits)
        }
        if (shortWeightUnits > 0n) {
          caps.push((shortNetHeadroomMicros * WEIGHT_SCALE) / shortWeightUnits)
        }
        if (caps.length === 0) {
          return absolute(currentNet) <= facts.maxNetExposureMicros ? facts.accountEquityMicros : 0n
        }
        return caps.reduce((minimum, value) => (value < minimum ? value : minimum))
      })()
      return Result.succeed(
        [
          facts.accountEquityMicros,
          capitalForNotional(grossHeadroomMicros),
          netCapitalCap,
          ...(remainingReferenceTurnover === null
            ? []
            : [
                capitalForNotional(
                  facts.disjointEntry === true
                    ? remainingReferenceTurnover
                    : remainingReferenceTurnover - currentReferenceGrossExposure,
                ),
              ]),
        ]
          .map(nonNegative)
          .reduce((minimum, value) => (value < minimum ? value : minimum)),
      )
    },
  )
}

export interface ExecutionTargetAllocationFacts {
  readonly allocationCapitalMicros: bigint
  readonly maxOrderNotionalMicros: bigint
  readonly maxSymbolExposureMicros: bigint
  readonly maxAdverseSlippageBps: bigint
  readonly targetWeights: Readonly<Record<string, number>>
}

export type ExecutionTargetAllocationFailure = {
  readonly _tag: 'InvalidTargetWeight'
  readonly symbol: string
  readonly cause: unknown
}

/** Buy limits round down; only the order cap needs slippage because exposure gates use reference prices. */
export const constrainExecutionTargetAllocationCapitalMicros = (
  facts: ExecutionTargetAllocationFacts,
): Result.Result<bigint, ExecutionTargetAllocationFailure> => {
  const referenceOrderLimit = referenceNotionalWithinSlippage(facts.maxOrderNotionalMicros, facts.maxAdverseSlippageBps)
  const targetNotionalLimit =
    referenceOrderLimit < facts.maxSymbolExposureMicros ? referenceOrderLimit : facts.maxSymbolExposureMicros
  return Object.entries(facts.targetWeights).reduce<Result.Result<bigint, ExecutionTargetAllocationFailure>>(
    (bounded, [symbol, weight]) =>
      Result.flatMap(bounded, (current) =>
        Result.mapError(scaledNumber(weight, `target weight for ${symbol}`, Number(WEIGHT_SCALE)), (cause) => ({
          _tag: 'InvalidTargetWeight' as const,
          symbol,
          cause,
        })).pipe(
          Result.map((weightUnits) => {
            if (weightUnits === 0n) return current
            const targetBound = (targetNotionalLimit * WEIGHT_SCALE) / weightUnits
            return targetBound < current ? targetBound : current
          }),
        ),
      ),
    Result.succeed(nonNegative(facts.allocationCapitalMicros)),
  )
}

export const capitalGrantKey = (grant: CapitalGrant): string =>
  grant._tag === 'Qualified' ? grant.qualification.runId : grant.planHash

export type LegacyCapitalGrantGenerationBinding =
  | {
      readonly schemaVersion: typeof legacyAuthorityGenerationV2SchemaVersion
      readonly qualificationRunId: string
      readonly qualificationLockId: string
      readonly qualificationResultHash: string
    }
  | {
      readonly schemaVersion: typeof legacyAuthorityGenerationV3SchemaVersion
      readonly grant: Extract<CapitalGrant, { readonly _tag: 'Research' }>
    }

/** Projects legacy qualification-bound history into the mandate grant without rewriting durable rows. */
export const capitalGrantFromLegacyGeneration = (generation: LegacyCapitalGrantGenerationBinding): CapitalGrant =>
  generation.schemaVersion === legacyAuthorityGenerationV3SchemaVersion
    ? generation.grant
    : {
        _tag: 'Qualified',
        qualification: {
          runId: generation.qualificationRunId,
          lockId: generation.qualificationLockId,
          resultHash: generation.qualificationResultHash,
        },
      }

export type ExecutionMandateFailure = { readonly _tag: 'IdentityDrift' }

export interface ExecutionMandateAuthorityFacts {
  readonly generationHash: string
  readonly version?: number
  readonly requestHash?: string
  readonly sourceGenerationHash: string
  readonly currentGenerationMatchesRequest: boolean
  readonly maximum: 'OBSERVE' | 'PAPER'
  readonly effective: 'OBSERVE' | 'PAPER'
  readonly kill: 'CLEAR' | 'ACTIVE'
  readonly reason?: string
}

export const strategyProtocolCutoverRestrictionReason = 'BLOCKED_STRATEGY_PROTOCOL_CUTOVER'

export const executionCycleRestrictionSubject = 'execution cycle loop'
export const executionActivationRestrictionSubject = 'execution activation lease'
/** Persistence-only subject retained for the durable completion reason consumed by migrated database predicates. */
export const executionMandateCompletionPersistenceSubject = 'execution episode'
export const executionMandateFailureRestrictionPrefix = `${executionCycleRestrictionSubject} restricted effective authority:`
export const legacyExecutionMandateFailureRestrictionPrefix =
  'PAPER autonomous cycle loop restricted effective authority:'
export const legacyExecutionMandateFailureRestrictionPattern =
  '^bound PAPER cycle [0-9a-f]{64} restricted effective authority: intent [0-9a-f]{64} (submit settled (denied|rejected)|ended (BLOCKED|CANCELED|EXPIRED|REJECTED|without outcome))$'
const legacyExecutionMandateFailureRestriction = new RegExp(legacyExecutionMandateFailureRestrictionPattern)
export const reconciliationDiscrepancyRestrictionPattern = '^reconciliation discrepancy [0-9a-f]{64}$'
const reconciliationDiscrepancyRestriction = new RegExp(reconciliationDiscrepancyRestrictionPattern)

/** Accepts only system-authored failure restrictions; operator kills and malformed legacy reasons stay fail-closed. */
export const isExecutionMandateFailureRestriction = (reason: string | undefined): boolean =>
  reason?.startsWith(executionMandateFailureRestrictionPrefix) === true ||
  reason?.startsWith(legacyExecutionMandateFailureRestrictionPrefix) === true ||
  (reason !== undefined &&
    (legacyExecutionMandateFailureRestriction.test(reason) || reconciliationDiscrepancyRestriction.test(reason)))

const unfinishedCycleReadFailure = 'oldest unfinished mutation cycle read failed'

/** A database read failed before a cycle, intent, or broker mutation could advance. */
export const isExecutionCyclePreflightStoreRestriction = (reason: string | undefined): boolean =>
  reason === `${executionMandateFailureRestrictionPrefix} read-oldest-unfinished: ${unfinishedCycleReadFailure}` ||
  reason === `${executionMandateFailureRestrictionPrefix} recover-cycle: ${unfinishedCycleReadFailure}`

/** Restrictions whose current bound cycle must be allowed to reach the existing terminal recovery owner. */
export const isExecutionMandateRecoveryRestriction = (reason: string | undefined): boolean =>
  reason === strategyProtocolCutoverRestrictionReason ||
  reason === 'BLOCKED_AVAILABLE_HISTORY_CUTOVER' ||
  reason === 'BLOCKED_CONTINUOUS_CASH_SPOT_CUTOVER' ||
  reason === reconciliationIncompleteRestrictionReason ||
  isExecutionMandateFailureRestriction(reason)

/** Durable persisted reason retained byte-for-byte so existing database rearm predicates keep accepting new mandates. */
export const executionMandateCompletedRestrictionReason = `${executionMandateCompletionPersistenceSubject} restricted effective authority: flat exact receipt finalized`
export const legacyV1CompletedRestrictionReason =
  'PAPER episode restricted effective authority: flat exact receipt finalized'
export const executionActivationExpiredRestrictionReason = `${executionActivationRestrictionSubject} restricted effective authority: immutable activation request expired`
export const legacyExecutionActivationExpiredRestrictionReason =
  'PAPER activation lease restricted effective authority: immutable activation request expired'

export const isRetiredOneShotMandateRestriction = (reason: string | undefined): boolean =>
  reason === executionMandateCompletedRestrictionReason ||
  reason === legacyV1CompletedRestrictionReason ||
  reason === executionActivationExpiredRestrictionReason ||
  reason === legacyExecutionActivationExpiredRestrictionReason

// This approval is consumed by rotating out of the exact held generation. Migration 0244 verifies the fee settlement.
const feeHold = {
  generationHash: 'e5c4f69f351df391be18f300567f1eaa1dede32b28a01894231adb1213edb7d7',
  discrepancy: 'cf9a4fb90ac94c80dadf4d702be8e6fd9e557e19c799fd4595b97337a9097f80',
  requestHash: 'e9cdb9e2063adc8804b3d7bebfa90a86d960168426c035cc22fbabcef542b8dc',
} as const

export const feeRecoveryGenerationHash = sha256(
  ['bayn.paper-fee-recovery.v1', '2006', feeHold.generationHash, feeHold.discrepancy, feeHold.requestHash].join(':'),
)

export const executionAuthorityDisposition = (
  facts: Pick<
    ExecutionMandateAuthorityFacts,
    'maximum' | 'effective' | 'kill' | 'reason' | 'requestHash' | 'version'
  > & { readonly generationHash?: string },
) => {
  if (facts.maximum === 'OBSERVE' && facts.effective === 'OBSERVE') {
    if (facts.kill === 'CLEAR') return 'ObserveClear'
    if (
      facts.kill === 'ACTIVE' &&
      facts.version === 2006 &&
      facts.generationHash === feeHold.generationHash &&
      facts.reason === `reconciliation discrepancy ${feeHold.discrepancy}` &&
      facts.requestHash === feeHold.requestHash
    )
      return 'ObserveFeeRecovery'
    return facts.reason === reconciliationIncompleteRestrictionReason ? 'ObserveIncomplete' : 'ObserveHeld'
  }
  if (facts.maximum !== 'PAPER') return 'Unbound'
  if (facts.effective === 'PAPER' && facts.kill === 'CLEAR') return 'ExecutionClear'
  if (facts.effective !== 'OBSERVE' || facts.kill !== 'ACTIVE') return 'Unbound'
  if (isExecutionMandateRecoveryRestriction(facts.reason)) return 'ExecutionRecovery'
  if (isRetiredOneShotMandateRestriction(facts.reason)) return 'ExecutionRetired'
  return 'ExecutionHeld'
}

export type ExecutionMandateAuthorityDecision =
  | { readonly _tag: 'Activate' }
  | { readonly _tag: 'Rearm'; readonly feeRecoveryGenerationHash?: string }
  | { readonly _tag: 'Resume' }
  | { readonly _tag: 'ResumeRestricted' }

export const decideExecutionMandateAuthority = (
  facts: ExecutionMandateAuthorityFacts,
): Result.Result<ExecutionMandateAuthorityDecision, ExecutionMandateFailure> => {
  const atSource = facts.generationHash === facts.sourceGenerationHash
  switch (executionAuthorityDisposition(facts)) {
    case 'ObserveClear':
      if (atSource) return Result.succeed({ _tag: 'Activate' })
      break
    case 'ObserveIncomplete':
      if (atSource) return Result.succeed({ _tag: 'Rearm' })
      break
    case 'ObserveFeeRecovery':
      if (atSource) return Result.succeed({ _tag: 'Rearm', feeRecoveryGenerationHash })
      break
    case 'ExecutionClear':
      if (facts.currentGenerationMatchesRequest) return Result.succeed({ _tag: 'Resume' })
      if (!atSource) return Result.succeed({ _tag: 'Rearm' })
      break
    case 'ExecutionRetired':
      if (!atSource) return Result.succeed({ _tag: 'Rearm' })
      break
    case 'ExecutionRecovery':
      if (atSource) break
      if (
        (facts.reason === strategyProtocolCutoverRestrictionReason && !facts.currentGenerationMatchesRequest) ||
        facts.reason === reconciliationIncompleteRestrictionReason ||
        isExecutionCyclePreflightStoreRestriction(facts.reason)
      )
        return Result.succeed({ _tag: 'Rearm' })
      if (isExecutionMandateFailureRestriction(facts.reason))
        return Result.succeed({ _tag: facts.currentGenerationMatchesRequest ? 'ResumeRestricted' : 'Rearm' })
      break
    case 'ObserveHeld':
    case 'ExecutionHeld':
    case 'Unbound':
      break
  }
  return Result.fail({ _tag: 'IdentityDrift' })
}

export type ExecutionMandateCycleTerminalizationDecision =
  | { readonly _tag: 'WaitForClose' }
  | { readonly _tag: 'Block' }
  | { readonly _tag: 'Complete' }

export const decideExecutionMandateCycleTerminalization = (input: {
  readonly closeOnly: boolean
  readonly observedAt: string
  readonly entryCutoffAt?: string
  readonly entryHasUnsuccessfulIntent: boolean
  readonly entrySettledWithoutFill: boolean
}): ExecutionMandateCycleTerminalizationDecision => {
  if (!input.closeOnly && input.entryCutoffAt !== undefined && input.observedAt < input.entryCutoffAt) {
    return input.entrySettledWithoutFill ? { _tag: 'Complete' } : { _tag: 'WaitForClose' }
  }
  if (input.entryHasUnsuccessfulIntent) {
    return { _tag: 'Block' }
  }
  return { _tag: 'Complete' }
}
