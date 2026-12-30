import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { NonNegativeIntegerSchema, PositiveIntegerSchema, strictParseOptions } from '../schemas'
import type { XenonPlannedOrder } from '../strategy/xenon-intraday-core/signals'
import { parseUtcMillis } from '../time'
import { JevContractError } from './contract'

export const XENON_CONVERSION_POLICY_SCHEMA_VERSION = 'bayn.xenon-conversion-policy.v1' as const

export const XenonWinnerHoldEligibleTagPrefixSchema = Schema.Literals(['F1_', 'F3_W1A_'])
export type XenonWinnerHoldEligibleTagPrefix = typeof XenonWinnerHoldEligibleTagPrefixSchema.Type

export const XenonWinnerHoldPolicySchema = Schema.Struct({
  enabled: Schema.Boolean,
  eligibleTagPrefixes: Schema.Array(XenonWinnerHoldEligibleTagPrefixSchema).check(Schema.isUnique()),
  minimumUnrealizedPnlBps: NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(10_000)),
  requireFreshQuote: Schema.Literal(true),
  flattenLeadMinutes: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(60)),
})
export type XenonWinnerHoldPolicy = typeof XenonWinnerHoldPolicySchema.Type

export const XenonConversionPolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal(XENON_CONVERSION_POLICY_SCHEMA_VERSION),
  retireP2Mid: Schema.Boolean,
  retireMorningRebalance: Schema.Boolean,
  winnerHoldAtMaxHold: XenonWinnerHoldPolicySchema,
})
export type XenonConversionPolicy = typeof XenonConversionPolicySchema.Type

export const decodeXenonConversionPolicy = (
  input: unknown,
): Result.Result<XenonConversionPolicy, JevContractError> =>
  Schema.decodeUnknownResult(
    XenonConversionPolicySchema,
    strictParseOptions,
  )(input).pipe(
    Result.map((policy) =>
      Object.freeze({
        ...policy,
        winnerHoldAtMaxHold: Object.freeze({
          ...policy.winnerHoldAtMaxHold,
          eligibleTagPrefixes: Object.freeze([...policy.winnerHoldAtMaxHold.eligibleTagPrefixes]),
        }),
      }),
    ),
    Result.mapError(
      (cause) => new JevContractError({ message: 'Invalid Xenon conversion policy configuration', cause }),
    ),
  )

export const xenonConversionPolicyHash = (policy: XenonConversionPolicy): Result.Result<string, JevContractError> =>
  canonicalHashV1Result(policy).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Failed to hash Xenon conversion policy', cause })),
  )

/**
 * Legacy V60 conversion behavior (opt-out baseline; zero changes relative to `main`).
 */
export const legacyV60XenonConversionPolicy: XenonConversionPolicy = Object.freeze({
  schemaVersion: XENON_CONVERSION_POLICY_SCHEMA_VERSION,
  retireP2Mid: false,
  retireMorningRebalance: false,
  winnerHoldAtMaxHold: Object.freeze({
    enabled: false,
    eligibleTagPrefixes: Object.freeze(['F1_', 'F3_W1A_'] as const),
    minimumUnrealizedPnlBps: 0,
    requireFreshQuote: true,
    flattenLeadMinutes: 5,
  }),
})
export const legacyV60XenonConversionPolicyHash: string = Result.getOrThrow(
  xenonConversionPolicyHash(legacyV60XenonConversionPolicy),
)

/**
 * Opt-in 0-DOF opening-core conversion policy (`opening_core_winner_hold_v1`):
 * 1. Retires rolling midday `P2_MID_*` / `P2_EXIT` entries (negative after-cost on 10-year DEV panels).
 * 2. Retires the 10:00 ET contrarian `F3_W1B_ETF` / `F3_W1B_DROP` rebalance (negative gross in 9/10 DEV years).
 * 3. Extends profitable opening (`F1_*`, `F3_W1A_*`) positions past the 119m pre-noon cutoff to session flatten
 *    only when a fresh closing-side quote confirms strictly positive unrealized PnL above `minimumUnrealizedPnlBps`.
 */
export const openingCoreWinnerHoldConversionPolicy: XenonConversionPolicy = Object.freeze({
  schemaVersion: XENON_CONVERSION_POLICY_SCHEMA_VERSION,
  retireP2Mid: true,
  retireMorningRebalance: true,
  winnerHoldAtMaxHold: Object.freeze({
    enabled: true,
    eligibleTagPrefixes: Object.freeze(['F1_', 'F3_W1A_'] as const),
    minimumUnrealizedPnlBps: 0,
    requireFreshQuote: true,
    flattenLeadMinutes: 5,
  }),
})
export const openingCoreWinnerHoldConversionPolicyHash: string = Result.getOrThrow(
  xenonConversionPolicyHash(openingCoreWinnerHoldConversionPolicy),
)

export type XenonConversionOrderSuppressionReason =
  | 'ADMITTED'
  | 'P2_MID_RETIRED'
  | 'MORNING_REBALANCE_RETIRED'

export interface XenonConversionOrderVerdict {
  readonly admitted: boolean
  readonly reason: XenonConversionOrderSuppressionReason
}

export const admitsXenonPlannedOrderUnderConversionPolicy = (
  order: Pick<XenonPlannedOrder, 'action' | 'tag'>,
  policy: XenonConversionPolicy,
): XenonConversionOrderVerdict => {
  if (policy.retireP2Mid && (order.tag.startsWith('P2_MID') || order.tag === 'P2_EXIT')) {
    return { admitted: false, reason: 'P2_MID_RETIRED' }
  }
  if (policy.retireMorningRebalance && (order.tag === 'F3_W1B_ETF' || order.tag === 'F3_W1B_DROP')) {
    return { admitted: false, reason: 'MORNING_REBALANCE_RETIRED' }
  }
  return { admitted: true, reason: 'ADMITTED' }
}

export interface XenonConversionOrderFilterResult<Order extends Pick<XenonPlannedOrder, 'action' | 'tag'>> {
  readonly admittedOrders: readonly Order[]
  readonly suppressedOrders: readonly {
    readonly order: Order
    readonly reason: Exclude<XenonConversionOrderSuppressionReason, 'ADMITTED'>
  }[]
  readonly suppressionCounts: Readonly<{
    readonly P2_MID_RETIRED: number
    readonly MORNING_REBALANCE_RETIRED: number
  }>
}

export const filterXenonPlannedOrdersByConversionPolicy = <Order extends Pick<XenonPlannedOrder, 'action' | 'tag'>>(
  orders: readonly Order[],
  policy: XenonConversionPolicy,
): XenonConversionOrderFilterResult<Order> => {
  const admittedOrders: Order[] = []
  const suppressedOrders: {
    readonly order: Order
    readonly reason: Exclude<XenonConversionOrderSuppressionReason, 'ADMITTED'>
  }[] = []
  let p2MidRetired = 0
  let morningRebalanceRetired = 0
  for (const order of orders) {
    const verdict = admitsXenonPlannedOrderUnderConversionPolicy(order, policy)
    if (verdict.admitted || verdict.reason === 'ADMITTED') {
      admittedOrders.push(order)
      continue
    }
    if (verdict.reason === 'P2_MID_RETIRED') p2MidRetired += 1
    else morningRebalanceRetired += 1
    suppressedOrders.push({ order, reason: verdict.reason })
  }
  return {
    admittedOrders,
    suppressedOrders,
    suppressionCounts: {
      P2_MID_RETIRED: p2MidRetired,
      MORNING_REBALANCE_RETIRED: morningRebalanceRetired,
    },
  }
}

export type XenonWinnerHoldDecisionAction = 'EXTEND_TO_FLATTEN' | 'HOLD_WITHIN_WINDOW' | 'EXIT_MAXIMUM_HOLD'

export type XenonWinnerHoldDecisionReason =
  | 'POLICY_DISABLED'
  | 'INELIGIBLE_TAG'
  | 'AT_OR_PAST_FLATTEN'
  | 'BEFORE_MAXIMUM_HOLD_DUE'
  | 'STALE_OR_MISSING_QUOTE'
  | 'NON_POSITIVE_UNREALIZED_PNL'
  | 'WINNER_HOLD_EXTENDED'

export interface XenonWinnerHoldDecision {
  readonly action: XenonWinnerHoldDecisionAction
  readonly reason: XenonWinnerHoldDecisionReason
  readonly extendedDueAt: string | null
  readonly unrealizedBpsMicros: string | null
}

const BPS_SCALE = 10_000n
const MICROS_SCALE = 1_000_000n

/**
 * Pure, exact `bigint`-micros Winner-Hold evaluator applied at the existing maximum-hold checkpoint.
 * Fails closed to `EXIT_MAXIMUM_HOLD` on disabled policy, ineligible setup/tag, invalid/past-flatten
 * timestamps, missing/stale/non-positive quote or entry price, or non-positive unrealized PnL.
 */
export const evaluateXenonWinnerHoldAtMaxHold = (input: {
  readonly side: 'LONG' | 'SHORT'
  readonly tag: string
  readonly setup: string
  readonly entryPriceMicros: bigint
  readonly closingMarkPriceMicros: bigint | null
  readonly quoteFresh: boolean
  readonly maximumHoldDueAt: string
  readonly observedAt: string
  readonly sessionCloseAt: string
  readonly flattenBeforeCloseMinutes: number
  readonly policy: XenonConversionPolicy
}): XenonWinnerHoldDecision => {
  const { policy } = input
  if (!policy.winnerHoldAtMaxHold.enabled) {
    return { action: 'EXIT_MAXIMUM_HOLD', reason: 'POLICY_DISABLED', extendedDueAt: null, unrealizedBpsMicros: null }
  }
  if (
    input.setup !== 'XENON_V2D' ||
    !policy.winnerHoldAtMaxHold.eligibleTagPrefixes.some((prefix) => input.tag.startsWith(prefix))
  ) {
    return { action: 'EXIT_MAXIMUM_HOLD', reason: 'INELIGIBLE_TAG', extendedDueAt: null, unrealizedBpsMicros: null }
  }
  const observedMs = parseUtcMillis(input.observedAt)
  const dueMs = parseUtcMillis(input.maximumHoldDueAt)
  const closeMs = parseUtcMillis(input.sessionCloseAt)
  if (
    observedMs === undefined ||
    dueMs === undefined ||
    closeMs === undefined ||
    !Number.isFinite(input.flattenBeforeCloseMinutes) ||
    input.flattenBeforeCloseMinutes < 0
  ) {
    return { action: 'EXIT_MAXIMUM_HOLD', reason: 'AT_OR_PAST_FLATTEN', extendedDueAt: null, unrealizedBpsMicros: null }
  }
  const flattenLeadMinutes = Math.max(input.flattenBeforeCloseMinutes, policy.winnerHoldAtMaxHold.flattenLeadMinutes)
  const flattenAtMs = closeMs - flattenLeadMinutes * 60_000
  if (observedMs >= flattenAtMs || dueMs >= flattenAtMs) {
    return { action: 'EXIT_MAXIMUM_HOLD', reason: 'AT_OR_PAST_FLATTEN', extendedDueAt: null, unrealizedBpsMicros: null }
  }
  if (observedMs < dueMs) {
    return {
      action: 'HOLD_WITHIN_WINDOW',
      reason: 'BEFORE_MAXIMUM_HOLD_DUE',
      extendedDueAt: null,
      unrealizedBpsMicros: null,
    }
  }
  if (
    !input.quoteFresh ||
    input.closingMarkPriceMicros === null ||
    input.closingMarkPriceMicros <= 0n ||
    input.entryPriceMicros <= 0n
  ) {
    return {
      action: 'EXIT_MAXIMUM_HOLD',
      reason: 'STALE_OR_MISSING_QUOTE',
      extendedDueAt: null,
      unrealizedBpsMicros: null,
    }
  }
  const signedMove =
    input.side === 'LONG'
      ? input.closingMarkPriceMicros - input.entryPriceMicros
      : input.entryPriceMicros - input.closingMarkPriceMicros
  const unrealizedBpsMicros = ((signedMove * BPS_SCALE * MICROS_SCALE) / input.entryPriceMicros).toString()
  const profitable =
    signedMove > 0n &&
    signedMove * BPS_SCALE > input.entryPriceMicros * BigInt(policy.winnerHoldAtMaxHold.minimumUnrealizedPnlBps)
  if (!profitable) {
    return {
      action: 'EXIT_MAXIMUM_HOLD',
      reason: 'NON_POSITIVE_UNREALIZED_PNL',
      extendedDueAt: null,
      unrealizedBpsMicros,
    }
  }
  return {
    action: 'EXTEND_TO_FLATTEN',
    reason: 'WINNER_HOLD_EXTENDED',
    extendedDueAt: new Date(flattenAtMs).toISOString(),
    unrealizedBpsMicros,
  }
}
