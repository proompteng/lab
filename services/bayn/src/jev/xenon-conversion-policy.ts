import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '@/src/hash'
import { NonNegativeIntegerSchema, PositiveIntegerSchema, strictParseOptions } from '@/src/schemas'
import type { XenonPlannedOrder } from '@/src/strategy/xenon-intraday-core/signals'
import { parseUtcMillis } from '@/src/time'
import { JevContractError } from './contract'
import type { Position } from '@/src/execution/contracts'
import { isContinuousMarket, regularEquitySessions, type MarketHours } from '@/src/market-hours'
import type { IntradayQuote } from '@/src/market-data/intraday/model'
import { compareIntradayInstants } from '@/src/market-data/intraday/time'
import { quantityScale } from '@/src/quantity'
import { isUtcSourceTimestamp } from '@/src/schemas'
import { priceNumberToMicros } from '@/src/strategy/execution-model/fixed-point'
import { isShortExitPlan, type FundedEntryExitPlan } from '@/src/strategy/funded-exit-plan'
import { defaultXenonIntradayCorePolicy } from '@/src/strategy/xenon-intraday-core/policy'
import { XENON_ORDER_TAGS } from '@/src/strategy/xenon-intraday-core/signals'
import {
  jevMaximumHoldSchedule,
  jevProtectiveQuoteIsFresh,
  xenonExitCheckpoint,
  JevExitReason,
  type JevExitEvidenceMaterial,
} from './exit'
import { isPaperXenonV60OrNewerProtocol } from './xenon-rolling-flags'
import { evaluateXenonPlanWithFullBasket, type XenonSignalOptions } from './xenon-signals'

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

export const decodeXenonConversionPolicy = (input: unknown): Result.Result<XenonConversionPolicy, JevContractError> =>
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

// Compare holding profitable opening positions until the session flatten deadline.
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

export type XenonConversionOrderSuppressionReason = 'ADMITTED' | 'P2_MID_RETIRED' | 'MORNING_REBALANCE_RETIRED'

export interface XenonConversionOrderVerdict {
  readonly admitted: boolean
  readonly reason: XenonConversionOrderSuppressionReason
}

export const admitsXenonPlannedOrderUnderConversionPolicy = (
  order: Pick<XenonPlannedOrder, 'action' | 'tag'>,
  policy: XenonConversionPolicy,
): XenonConversionOrderVerdict => {
  if (policy.retireP2Mid && order.action === 'ENTER' && order.tag.startsWith('P2_MID_')) {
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
  | 'INVALID_SESSION_OR_PROTOCOL'
  | 'AT_OR_PAST_FLATTEN'
  | 'BEFORE_MAXIMUM_HOLD_DUE'
  | 'MISSED_CHECKPOINT'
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
  readonly checkpointAt: string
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
    (input.tag === 'F3_W1A_L' && input.side !== 'LONG') ||
    (input.tag === 'F3_W1A_S' && input.side !== 'SHORT') ||
    !XENON_ORDER_TAGS.some((tag) => tag === input.tag) ||
    !policy.winnerHoldAtMaxHold.eligibleTagPrefixes.some((prefix) => input.tag.startsWith(prefix))
  ) {
    return { action: 'EXIT_MAXIMUM_HOLD', reason: 'INELIGIBLE_TAG', extendedDueAt: null, unrealizedBpsMicros: null }
  }
  const observedMs = parseUtcMillis(input.observedAt)
  const dueMs = parseUtcMillis(input.checkpointAt)
  const closeMs = parseUtcMillis(input.sessionCloseAt)
  if (
    observedMs === undefined ||
    dueMs === undefined ||
    closeMs === undefined ||
    !isUtcSourceTimestamp(input.observedAt) ||
    !isUtcSourceTimestamp(input.checkpointAt) ||
    !isUtcSourceTimestamp(input.sessionCloseAt) ||
    !Number.isSafeInteger(input.flattenBeforeCloseMinutes) ||
    input.flattenBeforeCloseMinutes < 0
  ) {
    return { action: 'EXIT_MAXIMUM_HOLD', reason: 'AT_OR_PAST_FLATTEN', extendedDueAt: null, unrealizedBpsMicros: null }
  }
  const flattenLeadMinutes = Math.max(input.flattenBeforeCloseMinutes, policy.winnerHoldAtMaxHold.flattenLeadMinutes)
  const flattenAtMs = closeMs - flattenLeadMinutes * 60_000
  if (observedMs >= flattenAtMs || dueMs >= flattenAtMs) {
    return { action: 'EXIT_MAXIMUM_HOLD', reason: 'AT_OR_PAST_FLATTEN', extendedDueAt: null, unrealizedBpsMicros: null }
  }
  const relative = compareIntradayInstants(input.observedAt, input.checkpointAt)
  if (relative > 0)
    return { action: 'EXIT_MAXIMUM_HOLD', reason: 'MISSED_CHECKPOINT', extendedDueAt: null, unrealizedBpsMicros: null }
  if (relative < 0) {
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

// Scope conversion to hypothetical baskets. The production planner and managed exits do not read these options.
export const evaluateXenonConversionBasket = (
  observation: Parameters<typeof evaluateXenonPlanWithFullBasket>[0],
  policy: XenonConversionPolicy,
  options?: XenonSignalOptions,
) => {
  const baseline = evaluateXenonPlanWithFullBasket(observation, options)
  if (!isPaperXenonV60OrNewerProtocol(observation.protocol)) return baseline
  const admits = (order: XenonPlannedOrder) => admitsXenonPlannedOrderUnderConversionPolicy(order, policy).admitted
  return baseline.pipe(
    Result.map((plan) => ({
      ...plan,
      orders: plan.orders.filter(admits),
      fullOriginatingOrders: plan.fullOriginatingOrders.filter(admits),
      featureContexts: plan.featureContexts.filter(({ order }) => admits(order)),
    })),
  )
}

// Only the experimental basket may omit its planned morning rotation. Keep every other exit intact.
export const xenonConversionCheckpoint = (
  policy: XenonConversionPolicy,
  ...args: Parameters<typeof xenonExitCheckpoint>
) => {
  const reason = xenonExitCheckpoint(...args)
  const protocol = args[0]
  return policy.retireMorningRebalance &&
    protocol.schemaVersion !== undefined &&
    isPaperXenonV60OrNewerProtocol({ schemaVersion: protocol.schemaVersion }) &&
    reason === JevExitReason.XenonRebalance
    ? undefined
    : reason
}

const closingMark = (
  plan: FundedEntryExitPlan,
  position: Pick<Position, 'symbol' | 'quantityAtoms' | 'averageEntryPriceMicros'>,
  quote:
    | Pick<IntradayQuote, 'symbol' | 'eventAt' | 'ingestedAt' | 'bidPrice' | 'bidSize' | 'askPrice' | 'askSize'>
    | undefined,
  observedAt: string,
  maximumAgeMs: number,
): bigint | null => {
  if (
    quote === undefined ||
    position.symbol !== plan.levels.symbol ||
    quote.symbol !== position.symbol ||
    !/^-?[1-9][0-9]*$/.test(position.quantityAtoms) ||
    !isUtcSourceTimestamp(quote.eventAt) ||
    !isUtcSourceTimestamp(quote.ingestedAt) ||
    !isUtcSourceTimestamp(observedAt) ||
    compareIntradayInstants(quote.eventAt, quote.ingestedAt) > 0 ||
    compareIntradayInstants(quote.ingestedAt, observedAt) > 0 ||
    !Number.isSafeInteger(maximumAgeMs) ||
    maximumAgeMs < 0 ||
    !jevProtectiveQuoteIsFresh(quote, observedAt, maximumAgeMs) ||
    !(quote.bidPrice > 0 && quote.askPrice >= quote.bidPrice && Number.isFinite(quote.askPrice)) ||
    !Number.isSafeInteger(quote.bidSize) ||
    !Number.isSafeInteger(quote.askSize) ||
    quote.bidSize <= 0 ||
    quote.askSize <= 0
  )
    return null
  const short = isShortExitPlan(plan)
  const atoms = BigInt(position.quantityAtoms) * (short ? -1n : 1n)
  const depth = BigInt(short ? quote.askSize : quote.bidSize) * quantityScale
  if (atoms <= 0n || atoms > BigInt(plan.maximumQuantityAtoms) || atoms > depth) return null
  const mark = short
    ? priceNumberToMicros(quote.askPrice, 'ask', 'UP')
    : priceNumberToMicros(quote.bidPrice, 'bid', 'DOWN')
  if (Result.isFailure(mark) || mark.success <= 0n) return null
  const stop = BigInt(plan.levels.stopPriceMicros)
  const target = BigInt(plan.levels.profitLimitPriceMicros)
  if (short ? mark.success >= stop || mark.success <= target : mark.success <= stop || mark.success >= target)
    return null
  return mark.success
}

const parsePositiveEntryMicros = (value: string): bigint => {
  if (!/^[1-9][0-9]*$/.test(value)) return 0n
  return BigInt(value)
}

// Evaluate the hypothetical hold at the first scheduled exit, before any future mark is available.
export const evaluateXenonMaximumHoldConversion = (input: {
  readonly protocol: Pick<JevExitEvidenceMaterial['protocol'], 'schemaVersion' | 'maximumQuoteAgeMs'> & {
    readonly flattenBeforeCloseMinutes?: number
  }
  readonly plan: FundedEntryExitPlan
  readonly position: Parameters<typeof closingMark>[1]
  readonly calendar: MarketHours
  readonly sessionDate: string
  readonly observedAt: string
  readonly firstFillAt: string
  readonly closingQuote: Parameters<typeof closingMark>[2]
  readonly conversionPolicy: XenonConversionPolicy
}): {
  readonly decision: XenonWinnerHoldDecision
  readonly schedule: ReturnType<typeof jevMaximumHoldSchedule>
  readonly effectiveMaximumHoldDueAt: string
} => {
  if (!isUtcSourceTimestamp(input.firstFillAt)) throw new Error('Invalid first fill timestamp')
  const schedule = jevMaximumHoldSchedule(input.firstFillAt, input.plan, input.protocol)
  const source = input.plan.levels.source
  const setup = 'setup' in source && typeof source.setup === 'string' ? source.setup : ''
  const tag = 'tag' in source && typeof source.tag === 'string' ? source.tag : ''
  const short = isShortExitPlan(input.plan)
  const regularSession = isContinuousMarket(input.calendar)
    ? undefined
    : regularEquitySessions(input.calendar).find(({ date }) => date === input.sessionDate)
  if (
    regularSession === undefined ||
    input.protocol.schemaVersion === undefined ||
    !isPaperXenonV60OrNewerProtocol({ schemaVersion: input.protocol.schemaVersion }) ||
    compareIntradayInstants(input.firstFillAt, regularSession.openAt) < 0 ||
    compareIntradayInstants(input.firstFillAt, regularSession.closeAt) >= 0
  ) {
    const decision: XenonWinnerHoldDecision = {
      action: 'EXIT_MAXIMUM_HOLD',
      reason: 'INVALID_SESSION_OR_PROTOCOL',
      extendedDueAt: null,
      unrealizedBpsMicros: null,
    }
    return { decision, schedule, effectiveMaximumHoldDueAt: schedule.maximumHoldDueAt }
  }
  const closingMarkPriceMicros = closingMark(
    input.plan,
    input.position,
    input.closingQuote,
    input.observedAt,
    input.protocol.maximumQuoteAgeMs,
  )
  const flattenBeforeCloseMinutes = Math.max(
    input.protocol.flattenBeforeCloseMinutes ?? defaultXenonIntradayCorePolicy.hardFlatBeforeCloseMinutes,
    defaultXenonIntradayCorePolicy.hardFlatBeforeCloseMinutes,
  )
  const decision = evaluateXenonWinnerHoldAtMaxHold({
    side: short ? 'SHORT' : 'LONG',
    tag,
    setup,
    entryPriceMicros: parsePositiveEntryMicros(input.position.averageEntryPriceMicros),
    closingMarkPriceMicros,
    quoteFresh: closingMarkPriceMicros !== null,
    checkpointAt: schedule.maximumHoldExitAt ?? schedule.maximumHoldDueAt,
    observedAt: input.observedAt,
    sessionCloseAt: regularSession.closeAt,
    flattenBeforeCloseMinutes,
    policy: input.conversionPolicy,
  })
  const effectiveMaximumHoldDueAt =
    decision.action === 'EXTEND_TO_FLATTEN' && decision.extendedDueAt !== null
      ? decision.extendedDueAt
      : schedule.maximumHoldDueAt
  return { decision, schedule, effectiveMaximumHoldDueAt }
}
